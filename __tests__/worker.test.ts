import fs from 'fs'
import os from 'os'
import path from 'path'
import type { AnalysisProvider } from '../src/ai/analyze'
import { createDefaultLimits } from '../src/config'
import { MalformedAnalysisError, PermanentError, TransientError } from '../src/errors'
import type { GitHubProvider } from '../src/github/client'
import { formatReviewMarker } from '../src/github/reviewer'
import { computeLogicalReviewKey } from '../src/queue/identity'
import { FileJobStore } from '../src/queue/store'
import { ReviewWorker } from '../src/queue/worker'
import { createLogger } from '../src/utils/logger'

const SHA_OLD = '1111111111111111111111111111111111111111'
const SHA_NEW = '2222222222222222222222222222222222222222'
const BASE_SHA = '3333333333333333333333333333333333333333'
const BOT_LOGIN = 'codereview-bot[bot]'
const VALID_PATCH = '@@ -0,0 +1,2 @@\n+const a = 1\n+export { a }\n'

function makeBaseGitHub(overrides: Partial<GitHubProvider> = {}): GitHubProvider {
  return {
    getPullRequest: jest.fn().mockResolvedValue({
      number: 1,
      state: 'open',
      headSha: SHA_OLD,
      baseSha: BASE_SHA,
      draft: false,
    }),
    compareRevisions: jest.fn().mockResolvedValue({
      files: [
        { filename: 'src/app.ts', status: 'modified', additions: 2, deletions: 0, patch: VALID_PATCH },
      ],
      baseSha: BASE_SHA,
      headSha: SHA_OLD,
      totalCommits: 1,
      snapshotVerified: true,
      truncated: false,
      missingPatchFiles: [],
    }),
    listPullRequestFiles: jest.fn().mockResolvedValue({
      files: [
        { filename: 'src/app.ts', status: 'modified', additions: 2, deletions: 0, patch: VALID_PATCH },
      ],
      pagesFetched: 1,
      truncated: false,
      revisionConsistent: true,
    }),
    listPullRequestReviews: jest.fn().mockResolvedValue({
      reviews: [],
      pagesFetched: 1,
      complete: true,
    }),
    createPullRequestReview: jest.fn().mockResolvedValue({ id: 101 }),
    ...overrides,
  }
}

function makeBaseAnalyzer(overrides: Partial<AnalysisProvider> = {}): AnalysisProvider {
  return {
    analyze: jest.fn().mockResolvedValue({
      score: 8.2,
      summary: 'Clean change.',
      issues: [],
    }),
    ...overrides,
  }
}

describe('ReviewWorker', () => {
  let tmpDir: string
  let store: FileJobStore
  let nowMs: number

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codereview-worker-test-'))
    store = new FileJobStore({ filePath: path.join(tmpDir, 'jobs.json') })
    await store.init()
    nowMs = 10_000
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function makeWorker(
    github: GitHubProvider,
    analyzer: AnalysisProvider,
    options: { maxAttempts?: number; botLogin?: string } = {}
  ) {
    return new ReviewWorker({
      store,
      github,
      analyzer,
      limits: createDefaultLimits({
        maxAttempts: options.maxAttempts ?? 3,
        baseBackoffMs: 100,
        maxBackoffMs: 1000,
        jobLeaseMs: 500,
        jobTimeoutMs: 5000,
      }),
      logger: createLogger({ silent: true }),
      botLogin: 'botLogin' in options ? options.botLogin : BOT_LOGIN,
      workerId: 'test-worker',
      now: () => nowMs,
      random: () => 1,
    })
  }

  it('retries transient analysis failures honoring Retry-After and posts evidence-linked COMMENT', async () => {
    const analyzer = makeBaseAnalyzer({
      analyze: jest
        .fn()
        .mockRejectedValueOnce(
          new TransientError('rate limited', { code: 'RATE_LIMITED', statusCode: 429, retryAfterMs: 400 })
        )
        .mockResolvedValueOnce({
          score: 3.0,
          summary: 'Critical issue found.',
          issues: [
            {
              file: 'src/app.ts',
              startLine: 1,
              endLine: 1,
              category: 'security',
              severity: 'critical',
              description: 'SQLi risk',
              impact: 'Data exposure',
              suggestion: 'Parameterize query',
            },
          ],
        }),
    })
    const github = makeBaseGitHub()
    const worker = makeWorker(github, analyzer)

    await store.enqueue(
      {
        deliveryId: 'd-transient',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )

    await worker.processOnce()
    const afterFirst = await store.getByDeliveryId('d-transient')
    expect(afterFirst?.status).toBe('pending')
    expect(afterFirst?.nextRunAt).toBe(nowMs + 400)
    expect(await worker.processOnce()).toBe(false)

    nowMs = afterFirst!.nextRunAt
    await worker.processOnce()
    const afterSecond = await store.getByDeliveryId('d-transient')
    expect(afterSecond?.status).toBe('succeeded')
    expect(afterSecond?.attempts).toBe(2)
    expect(afterSecond?.remoteReviewId).toBe(101)
    expect(afterSecond?.snapshotMode).toBe('immutable_compare')
    expect(afterSecond?.coverage?.status).toBe('full_supported_input')
    expect(afterSecond?.reviewEvent).toBe('COMMENT')
    expect(github.createPullRequestReview).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ commitId: SHA_OLD, event: 'COMMENT' }),
      expect.anything()
    )
  })

  it('fails safely to uncertain when trusted bot identity is missing during processing or reconciliation', async () => {
    const { logicalHash } = computeLogicalReviewKey({
      installationId: 7,
      owner: 'acme',
      repo: 'web',
      pullNumber: 1,
      headSha: SHA_OLD,
      baseSha: BASE_SHA,
      policyVersion: 'v1',
    })
    const github = makeBaseGitHub({
      listPullRequestReviews: jest.fn().mockResolvedValue({
        reviews: [
          {
            id: 42,
            body: `spoofed\n${formatReviewMarker(SHA_OLD, { logicalHash, jobId: 'job_x' })}`,
            commitId: SHA_OLD,
            userLogin: 'attacker-user',
          },
        ],
        pagesFetched: 1,
        complete: true,
      }),
    })
    const workerNoBot = makeWorker(github, makeBaseAnalyzer(), { botLogin: undefined })

    await store.enqueue(
      {
        deliveryId: 'd-no-bot-login',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )
    await workerNoBot.processOnce()
    const job = await store.getByDeliveryId('d-no-bot-login')
    expect(job?.status).toBe('uncertain')
    expect(job?.outcome).toBe('bot_identity_unavailable')

    // Reconciliation without BOT_LOGIN must refuse to confirm marker+SHA alone.
    const rec = await workerNoBot.reconcileUncertain()
    expect(rec).toEqual({ resolved: 0, stillUncertain: 1 })
    expect((await store.getByDeliveryId('d-no-bot-login'))?.status).toBe('uncertain')
  })

  it('rejects another author spoofing logical marker and commit SHA during reconciliation', async () => {
    const { logicalHash } = computeLogicalReviewKey({
      installationId: 7,
      owner: 'acme',
      repo: 'web',
      pullNumber: 1,
      headSha: SHA_OLD,
      baseSha: BASE_SHA,
      policyVersion: 'v1',
    })
    const github = makeBaseGitHub({
      createPullRequestReview: jest.fn().mockRejectedValue(
        new TransientError('timeout', { code: 'TIMEOUT' })
      ),
      listPullRequestReviews: jest
        .fn()
        .mockResolvedValueOnce({ reviews: [], pagesFetched: 1, complete: true })
        .mockResolvedValueOnce({
          reviews: [
            {
              id: 88,
              body: `spoof\n${formatReviewMarker(SHA_OLD, { logicalHash, jobId: 'job_fake' })}`,
              commitId: SHA_OLD,
              userLogin: 'spoofing-user',
            },
          ],
          pagesFetched: 1,
          complete: true,
        }),
    })
    const worker = makeWorker(github, makeBaseAnalyzer())
    await store.enqueue(
      {
        deliveryId: 'd-spoof-reconcile',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )
    await worker.processOnce()
    expect((await store.getByDeliveryId('d-spoof-reconcile'))?.status).toBe('uncertain')

    const rec = await worker.reconcileUncertain()
    expect(rec).toEqual({ resolved: 0, stillUncertain: 1 })
    expect((await store.getByDeliveryId('d-spoof-reconcile'))?.status).toBe('uncertain')
  })

  it('handles ambiguous POST response loss without reposting and reconciles to remote review ID', async () => {
    const remoteReviews: Array<{ id: number; body: string; commitId: string | null; userLogin: string | null }> = []
    const createPullRequestReview = jest.fn().mockImplementation(async (_target, review) => {
      remoteReviews.push({
        id: 777,
        body: review.body,
        commitId: review.commitId,
        userLogin: BOT_LOGIN,
      })
      throw new TransientError('GitHub API timeout', { code: 'TIMEOUT' })
    })
    const github = makeBaseGitHub({
      createPullRequestReview,
      listPullRequestReviews: jest.fn().mockImplementation(async () => ({
        reviews: [...remoteReviews],
        pagesFetched: 1,
        complete: true,
      })),
    })
    const worker = makeWorker(github, makeBaseAnalyzer())

    await store.enqueue(
      {
        deliveryId: 'd-ambig',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )

    await worker.processOnce()
    const uncertainJob = await store.getByDeliveryId('d-ambig')
    expect(uncertainJob?.status).toBe('uncertain')
    expect(uncertainJob?.postStatus).toBe('uncertain')
    expect(uncertainJob?.outcome).toBe('post_uncertain')

    expect(await worker.processOnce()).toBe(false)
    expect(createPullRequestReview).toHaveBeenCalledTimes(1)

    const reconciled = await worker.reconcileUncertain()
    expect(reconciled).toEqual({ resolved: 1, stillUncertain: 0 })
    const resolved = await store.getByDeliveryId('d-ambig')
    expect(resolved?.status).toBe('succeeded')
    expect(resolved?.outcome).toBe('reconciled_posted')
    expect(resolved?.postStatus).toBe('confirmed')
    expect(resolved?.remoteReviewId).toBe(777)
  })

  it('keeps job uncertain on negative complete or incomplete reconciliation lookups', async () => {
    const github = makeBaseGitHub({
      createPullRequestReview: jest.fn().mockRejectedValue(
        new TransientError('connection reset', { code: 'NETWORK_ERROR' })
      ),
      listPullRequestReviews: jest
        .fn()
        .mockResolvedValueOnce({ reviews: [], pagesFetched: 1, complete: true })
        .mockResolvedValueOnce({ reviews: [], pagesFetched: 1, complete: true })
        .mockResolvedValueOnce({ reviews: [], pagesFetched: 3, complete: false }),
    })
    const worker = makeWorker(github, makeBaseAnalyzer())

    await store.enqueue(
      {
        deliveryId: 'd-neg-reconcile',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )

    await worker.processOnce()
    expect((await store.getByDeliveryId('d-neg-reconcile'))?.status).toBe('uncertain')

    const r1 = await worker.reconcileUncertain()
    expect(r1).toEqual({ resolved: 0, stillUncertain: 1 })
    expect((await store.getByDeliveryId('d-neg-reconcile'))?.lastReconciliationNote).toContain(
      'negative lookup does not prove POST failure'
    )

    const r2 = await worker.reconcileUncertain()
    expect(r2).toEqual({ resolved: 0, stillUncertain: 1 })
    expect((await store.getByDeliveryId('d-neg-reconcile'))?.lastReconciliationNote).toContain(
      'Incomplete lookup'
    )
    expect(github.createPullRequestReview).toHaveBeenCalledTimes(1)
  })

  it('rejects ungrounded findings and reports partial coverage', async () => {
    const analyzer = makeBaseAnalyzer({
      analyze: jest.fn().mockResolvedValue({
        score: 6.0,
        summary: 'Bad ref test.',
        issues: [
          {
            file: 'src/nonexistent.ts',
            startLine: 10,
            endLine: 10,
            category: 'bug',
            severity: 'warning',
            description: 'Invented',
            impact: 'None',
            suggestion: 'Ignore',
          },
        ],
      }),
    })
    const github = makeBaseGitHub()
    const worker = makeWorker(github, analyzer)
    await store.enqueue(
      {
        deliveryId: 'd-bad-ref',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )
    await worker.processOnce()
    const job = await store.getByDeliveryId('d-bad-ref')
    expect(job?.status).toBe('succeeded')
    expect(job?.issuesCount).toBe(0)
    expect(job?.rejectedFindingsCount).toBe(1)
    expect(job?.coverage?.status).toBe('partial')
  })

  it('fails closed when pre-analysis review lookup is incomplete', async () => {
    const github = makeBaseGitHub({
      listPullRequestReviews: jest.fn().mockResolvedValue({
        reviews: [],
        pagesFetched: 3,
        complete: false,
      }),
    })
    const analyzer = makeBaseAnalyzer()
    const worker = makeWorker(github, analyzer)

    await store.enqueue(
      {
        deliveryId: 'd-incomplete-lookup',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )
    await worker.processOnce()
    const job = await store.getByDeliveryId('d-incomplete-lookup')
    expect(job?.status).toBe('uncertain')
    expect(job?.outcome).toBe('review_lookup_incomplete')
    expect(analyzer.analyze).not.toHaveBeenCalled()
    expect(github.createPullRequestReview).not.toHaveBeenCalled()
  })

  it('fails closed when immutable compare cannot verify coverage', async () => {
    const github = makeBaseGitHub({
      compareRevisions: jest.fn().mockResolvedValue({
        files: [],
        baseSha: BASE_SHA,
        headSha: SHA_OLD,
        totalCommits: 5,
        snapshotVerified: false,
        truncated: true,
        missingPatchFiles: [],
      }),
    })
    const analyzer = makeBaseAnalyzer()
    const worker = makeWorker(github, analyzer)

    await store.enqueue(
      {
        deliveryId: 'd-compare-unverified',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )
    await worker.processOnce()
    const job = await store.getByDeliveryId('d-compare-unverified')
    expect(job?.status).toBe('stale_skipped')
    expect(job?.outcome).toBe('analysis_unavailable')
    expect(analyzer.analyze).not.toHaveBeenCalled()
    expect(github.createPullRequestReview).not.toHaveBeenCalled()
  })

  it('fails closed when fallback listPullRequestFiles detects revision change mid-retrieval', async () => {
    const github = makeBaseGitHub({
      compareRevisions: undefined,
      listPullRequestFiles: jest.fn().mockResolvedValue({
        files: [],
        pagesFetched: 1,
        truncated: true,
        revisionConsistent: false,
        observedHeadSha: SHA_NEW,
      }),
    })
    const analyzer = makeBaseAnalyzer()
    const worker = makeWorker(github, analyzer)

    await store.enqueue(
      {
        deliveryId: 'd-mid-change',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )
    await worker.processOnce()
    const job = await store.getByDeliveryId('d-mid-change')
    expect(job?.status).toBe('stale_skipped')
    expect(job?.outcome).toBe('stale_head_during_retrieval')
    expect(analyzer.analyze).not.toHaveBeenCalled()
    expect(github.createPullRequestReview).not.toHaveBeenCalled()
  })

  it('fails immediately on permanent errors and malformed AI responses', async () => {
    const github = makeBaseGitHub()
    const analyzer = makeBaseAnalyzer({
      analyze: jest
        .fn()
        .mockRejectedValueOnce(new PermanentError('bad key', { code: 'UNAUTHORIZED', statusCode: 401 }))
        .mockRejectedValueOnce(new MalformedAnalysisError('bad schema')),
    })
    const worker = makeWorker(github, analyzer)

    await store.enqueue(
      {
        deliveryId: 'd-perm',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )
    await worker.processOnce()
    const permJob = await store.getByDeliveryId('d-perm')
    expect(permJob?.status).toBe('failed')
    expect(permJob?.attempts).toBe(1)
    expect(permJob?.lastErrorCode).toBe('UNAUTHORIZED')

    await store.enqueue(
      {
        deliveryId: 'd-malformed',
        owner: 'acme',
        repo: 'web',
        pullNumber: 2,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )
    await worker.processOnce()
    const malformedJob = await store.getByDeliveryId('d-malformed')
    expect(malformedJob?.status).toBe('failed')
    expect(malformedJob?.attempts).toBe(1)
    expect(malformedJob?.lastErrorCode).toBe('INVALID_AI_RESPONSE')
    expect(github.createPullRequestReview).not.toHaveBeenCalled()
  })

  it('skips posting when PR head changes before analysis or before posting', async () => {
    const analyzer = makeBaseAnalyzer()
    const githubBefore = makeBaseGitHub({
      getPullRequest: jest.fn().mockResolvedValue({
        number: 1,
        state: 'open',
        headSha: SHA_NEW,
        baseSha: BASE_SHA,
        draft: false,
      }),
    })
    const worker1 = makeWorker(githubBefore, analyzer)
    await store.enqueue(
      {
        deliveryId: 'd-stale-before',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )
    await worker1.processOnce()
    expect((await store.getByDeliveryId('d-stale-before'))?.outcome).toBe(
      'stale_head_before_analysis'
    )
    expect(analyzer.analyze).not.toHaveBeenCalled()

    const githubAfter = makeBaseGitHub({
      getPullRequest: jest
        .fn()
        .mockResolvedValueOnce({ number: 2, state: 'open', headSha: SHA_OLD, baseSha: BASE_SHA, draft: false })
        .mockResolvedValueOnce({ number: 2, state: 'open', headSha: SHA_NEW, baseSha: BASE_SHA, draft: false }),
    })
    const worker2 = makeWorker(githubAfter, analyzer)
    await store.enqueue(
      {
        deliveryId: 'd-stale-after',
        owner: 'acme',
        repo: 'web',
        pullNumber: 2,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )
    await worker2.processOnce()
    expect((await store.getByDeliveryId('d-stale-after'))?.outcome).toBe('stale_head_before_post')
    expect(githubAfter.createPullRequestReview).not.toHaveBeenCalled()
  })

  it('skips posting when a matching trusted bot review marker for the exact logical identity exists', async () => {
    const { logicalHash } = computeLogicalReviewKey({
      installationId: 7,
      owner: 'acme',
      repo: 'web',
      pullNumber: 1,
      headSha: SHA_OLD,
      baseSha: BASE_SHA,
      policyVersion: 'v1',
    })
    const github = makeBaseGitHub({
      listPullRequestReviews: jest.fn().mockResolvedValue({
        reviews: [
          {
            id: 5,
            body: `prev\n${formatReviewMarker(SHA_OLD, { logicalHash, jobId: 'job_old' })}`,
            commitId: SHA_OLD,
            userLogin: BOT_LOGIN,
          },
        ],
        pagesFetched: 1,
        complete: true,
      }),
    })
    const analyzer = makeBaseAnalyzer()
    const worker = makeWorker(github, analyzer)
    await store.enqueue(
      {
        deliveryId: 'd-already-posted',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )
    await worker.processOnce()
    const job = await store.getByDeliveryId('d-already-posted')
    expect(job?.status).toBe('succeeded')
    expect(job?.outcome).toBe('already_posted')
    expect(job?.remoteReviewId).toBe(5)
    expect(analyzer.analyze).not.toHaveBeenCalled()
    expect(github.createPullRequestReview).not.toHaveBeenCalled()
  })

  it('prevents external review POST when dispatch-intent persistence fails before rename', async () => {
    const github = makeBaseGitHub()
    const worker = makeWorker(github, makeBaseAnalyzer())
    const filePath = path.join(tmpDir, 'jobs.json')

    await store.enqueue(
      {
        deliveryId: 'd-intent-pre-fail',
        owner: 'acme',
        repo: 'web',
        pullNumber: 1,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )

    const origOpen = fs.promises.open
    let failCount = 1
    jest.spyOn(fs.promises, 'open').mockImplementation(async (target, ...rest) => {
      if (failCount > 0 && typeof target === 'string' && target.endsWith('.tmp')) {
        const disk = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
          jobs: Array<{ status: string }>
        }
        // Fail only on markPostIntent (after claimNext already persisted status=processing).
        if (disk.jobs[0]?.status === 'processing') {
          failCount -= 1
          throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
        }
      }
      return origOpen.call(fs.promises, target, ...rest)
    })

    await worker.processOnce()

    // External review POST MUST NOT have been authorized or dispatched.
    expect(github.createPullRequestReview).not.toHaveBeenCalled()
    const after = await store.getByDeliveryId('d-intent-pre-fail')
    expect(after?.postStatus).toBe('not_dispatched')
    expect(after?.status).toBe('failed')
    expect(after?.lastErrorCode).toBe('PERSISTENCE_ERROR')
  })

  it('prevents external review POST and transitions conservatively to uncertain on ambiguous dispatch-intent commit', async () => {
    const github = makeBaseGitHub()
    const worker = makeWorker(github, makeBaseAnalyzer())
    const filePath = path.join(tmpDir, 'jobs.json')

    await store.enqueue(
      {
        deliveryId: 'd-intent-ambig-fail',
        owner: 'acme',
        repo: 'web',
        pullNumber: 2,
        expectedHeadSha: SHA_OLD,
        baseSha: BASE_SHA,
        installationId: 7,
        action: 'opened',
        maxAttempts: 3,
      },
      nowMs
    )

    const origRename = fs.promises.rename
    let failRenameOnce = true
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (failRenameOnce) {
        const staged = JSON.parse(fs.readFileSync(String(oldPath), 'utf8')) as {
          jobs: Array<{ postStatus: string }>
        }
        if (staged.jobs.some((j) => j.postStatus === 'dispatching')) {
          failRenameOnce = false
          // Simulate durable replacement succeeding on disk followed by an ambiguous error.
          await origRename.call(fs.promises, oldPath, newPath)
          throw Object.assign(new Error('EIO after rename'), { code: 'EIO' })
        }
      }
      return origRename.call(fs.promises, oldPath, newPath)
    })

    await worker.processOnce()

    // External review POST MUST NOT have been authorized.
    expect(github.createPullRequestReview).not.toHaveBeenCalled()

    // Because disk actually committed postStatus=dispatching, worker must transition conservatively to uncertain.
    const after = await store.getByDeliveryId('d-intent-ambig-fail')
    expect(after?.status).toBe('uncertain')
    expect(after?.postStatus).toBe('uncertain')
    expect(after?.outcome).toBe('post_uncertain')

    // Subsequent worker tick must NOT re-claim or repost.
    expect(await worker.processOnce()).toBe(false)
    expect(github.createPullRequestReview).not.toHaveBeenCalled()

    // Restarted store sees the exact same uncertain state.
    const reopened = new FileJobStore({ filePath })
    await reopened.init()
    expect((await reopened.getByDeliveryId('d-intent-ambig-fail'))?.status).toBe('uncertain')
  })
})
