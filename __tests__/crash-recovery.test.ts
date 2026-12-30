import { execFileSync, spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createDefaultLimits } from '../src/config'
import type { ExistingReview, GitHubProvider } from '../src/github/client'
import { FileJobStore } from '../src/queue/store'
import { ReviewWorker } from '../src/queue/worker'
import { createLogger } from '../src/utils/logger'

const HEAD_SHA = '1111111111111111111111111111111111111111'
const BASE_SHA = '2222222222222222222222222222222222222222'
const BOT_LOGIN = 'codereview-bot[bot]'
const DIST_ENTRY = path.resolve(__dirname, '..', 'dist', 'queue', 'store.js')

describe('real child-process SIGKILL crash recovery', () => {
  let tmpDir: string
  let storePath: string
  let remotePath: string

  beforeAll(() => {
    if (!fs.existsSync(DIST_ENTRY)) {
      execFileSync(process.execPath, [require.resolve('typescript/bin/tsc')], {
        cwd: path.resolve(__dirname, '..'),
      })
    }
  })

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codereview-crash-test-'))
    storePath = path.join(tmpDir, 'jobs.json')
    remotePath = path.join(tmpDir, 'remote-reviews.json')
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('recovers durably accepted job after child process SIGKILL', async () => {
    const childScript = `
      const { FileJobStore } = require(${JSON.stringify(DIST_ENTRY)});
      (async () => {
        const store = new FileJobStore({ filePath: ${JSON.stringify(storePath)} });
        await store.init();
        await store.enqueue({
          deliveryId: 'crash-enqueue-1',
          owner: 'acme',
          repo: 'svc',
          pullNumber: 5,
          expectedHeadSha: ${JSON.stringify(HEAD_SHA)},
          baseSha: ${JSON.stringify(BASE_SHA)},
          installationId: 10,
          action: 'opened',
          maxAttempts: 3,
        }, 1000);
        process.kill(process.pid, 'SIGKILL');
      })();
    `
    const child = spawnSync(process.execPath, ['-e', childScript], { stdio: 'pipe' })
    expect(child.signal).toBe('SIGKILL')

    const reopened = new FileJobStore({ filePath: storePath })
    await reopened.init()
    const recovered = await reopened.getByDeliveryId('crash-enqueue-1')
    expect(recovered?.status).toBe('pending')
    expect(recovered?.postStatus).toBe('not_dispatched')

    const github: GitHubProvider = {
      getPullRequest: jest.fn().mockResolvedValue({
        number: 5,
        state: 'open',
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        draft: false,
      }),
      compareRevisions: jest.fn().mockResolvedValue({
        files: [
          {
            filename: 'src/a.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            patch: '@@ -0,0 +1,1 @@\n+const a = 1\n',
          },
        ],
        baseSha: BASE_SHA,
        headSha: HEAD_SHA,
        totalCommits: 1,
        snapshotVerified: true,
        truncated: false,
        missingPatchFiles: [],
      }),
      listPullRequestFiles: jest.fn(),
      listPullRequestReviews: jest.fn().mockResolvedValue({
        reviews: [],
        pagesFetched: 1,
        complete: true,
      }),
      createPullRequestReview: jest.fn().mockResolvedValue({ id: 500 }),
    }

    const worker = new ReviewWorker({
      store: reopened,
      github,
      analyzer: {
        analyze: jest.fn().mockResolvedValue({ score: 8, summary: 'Recovered.', issues: [] }),
      },
      limits: createDefaultLimits({ maxAttempts: 3, jobLeaseMs: 500 }),
      logger: createLogger({ silent: true }),
      botLogin: BOT_LOGIN,
      now: () => 2000,
    })

    expect(await worker.processOnce()).toBe(true)
    const finished = await reopened.getByDeliveryId('crash-enqueue-1')
    expect(finished?.status).toBe('succeeded')
    expect(finished?.remoteReviewId).toBe(500)
  })

  it('transitions to uncertain after SIGKILL post-remote-write, fences stale worker, and reconciles without reposting', async () => {
    const workerPath = path.resolve(__dirname, '..', 'dist', 'queue', 'worker.js')
    const configPath = path.resolve(__dirname, '..', 'dist', 'config.js')
    const loggerPath = path.resolve(__dirname, '..', 'dist', 'utils', 'logger.js')

    const childScript = `
      const fs = require('fs');
      const { FileJobStore } = require(${JSON.stringify(DIST_ENTRY)});
      const { ReviewWorker } = require(${JSON.stringify(workerPath)});
      const { createDefaultLimits } = require(${JSON.stringify(configPath)});
      const { createLogger } = require(${JSON.stringify(loggerPath)});

      (async () => {
        const store = new FileJobStore({ filePath: ${JSON.stringify(storePath)} });
        await store.init();
        await store.enqueue({
          deliveryId: 'crash-post-1',
          owner: 'acme',
          repo: 'svc',
          pullNumber: 9,
          expectedHeadSha: ${JSON.stringify(HEAD_SHA)},
          baseSha: ${JSON.stringify(BASE_SHA)},
          installationId: 10,
          action: 'opened',
          maxAttempts: 3,
        }, 1000);

        const github = {
          getPullRequest: async () => ({
            number: 9,
            state: 'open',
            headSha: ${JSON.stringify(HEAD_SHA)},
            baseSha: ${JSON.stringify(BASE_SHA)},
            draft: false,
          }),
          compareRevisions: async () => ({
            files: [{ filename: 'src/x.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -0,0 +1,1 @@\\n+const x = 1\\n' }],
            baseSha: ${JSON.stringify(BASE_SHA)},
            headSha: ${JSON.stringify(HEAD_SHA)},
            totalCommits: 1,
            snapshotVerified: true,
            truncated: false,
            missingPatchFiles: [],
          }),
          listPullRequestFiles: async () => ({ files: [], pagesFetched: 0, truncated: false }),
          listPullRequestReviews: async () => ({ reviews: [], pagesFetched: 1, complete: true }),
          createPullRequestReview: async (_target, review) => {
            // Persist simulated remote GitHub review, then hard-crash BEFORE returning to worker.
            const remote = [{
              id: 9001,
              body: review.body,
              commitId: review.commitId,
              userLogin: ${JSON.stringify(BOT_LOGIN)},
            }];
            fs.writeFileSync(${JSON.stringify(remotePath)}, JSON.stringify(remote), 'utf8');
            process.kill(process.pid, 'SIGKILL');
          },
        };

        const worker = new ReviewWorker({
          store,
          github,
          analyzer: {
            analyze: async () => ({ score: 7.5, summary: 'Crash after POST.', issues: [] }),
          },
          limits: createDefaultLimits({ maxAttempts: 3, jobLeaseMs: 500 }),
          logger: createLogger({ silent: true }),
          botLogin: ${JSON.stringify(BOT_LOGIN)},
          workerId: 'doomed-worker',
          now: () => 1000,
        });

        await worker.processOnce();
      })();
    `

    const child = spawnSync(process.execPath, ['-e', childScript], { stdio: 'pipe' })
    expect(child.signal).toBe('SIGKILL')
    expect(fs.existsSync(remotePath)).toBe(true)

    const reopened = new FileJobStore({ filePath: storePath })
    await reopened.init()
    const afterCrash = await reopened.getByDeliveryId('crash-post-1')
    expect(afterCrash?.status).toBe('processing')
    expect(afterCrash?.postStatus).toBe('dispatching')
    expect(afterCrash?.workerId).toBe('doomed-worker')

    // Expired lease MUST transition to uncertain instead of requeueing for blind retry.
    const reclaimed = await reopened.reclaimExpiredLeases(1600)
    expect(reclaimed).toHaveLength(1)
    expect(reclaimed[0].status).toBe('uncertain')
    expect(reclaimed[0].postStatus).toBe('uncertain')

    // Stale worker ownership MUST be rejected.
    expect(
      await reopened.markSucceeded(
        afterCrash!.jobId,
        'doomed-worker',
        { outcome: 'review_posted', remoteReviewId: 1234 },
        1700
      )
    ).toBe(false)

    const remoteReviews = JSON.parse(fs.readFileSync(remotePath, 'utf8')) as ExistingReview[]
    const createReview = jest.fn()
    const recoveryGithub: GitHubProvider = {
      getPullRequest: jest.fn(),
      listPullRequestFiles: jest.fn(),
      listPullRequestReviews: jest.fn().mockResolvedValue({
        reviews: remoteReviews,
        pagesFetched: 1,
        complete: true,
      }),
      createPullRequestReview: createReview,
    }

    const recoveryWorker = new ReviewWorker({
      store: reopened,
      github: recoveryGithub,
      analyzer: { analyze: jest.fn() },
      limits: createDefaultLimits({ maxAttempts: 3, jobLeaseMs: 500 }),
      logger: createLogger({ silent: true }),
      botLogin: BOT_LOGIN,
      workerId: 'recovery-worker',
      now: () => 1800,
    })

    // Worker must NOT re-claim or blindly repost an uncertain job.
    expect(await recoveryWorker.processOnce()).toBe(false)
    expect(createReview).not.toHaveBeenCalled()

    // Reconciliation discovers remote review #9001 by logical marker + bot identity + SHA.
    const rec = await recoveryWorker.reconcileUncertain()
    expect(rec).toEqual({ resolved: 1, stillUncertain: 0 })

    const finalJob = await reopened.getByDeliveryId('crash-post-1')
    expect(finalJob?.status).toBe('succeeded')
    expect(finalJob?.postStatus).toBe('confirmed')
    expect(finalJob?.outcome).toBe('reconciled_posted')
    expect(finalJob?.remoteReviewId).toBe(9001)
    expect(createReview).not.toHaveBeenCalled()
  })
})
