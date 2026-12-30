import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { parseAndValidateAnalysisResponse, type AnalysisProvider } from '../src/ai/analyze'
import { createDefaultLimits } from '../src/config'
import { PermanentError, TransientError } from '../src/errors'
import type {
  CreateReviewInput,
  ExistingReview,
  GitHubProvider,
  ListFilesResult,
  PullRequestMetadata,
  PullRequestTarget,
} from '../src/github/client'
import { FileJobStore } from '../src/queue/store'
import { ReviewWorker } from '../src/queue/worker'
import { createApp } from '../src/server'
import { createLogger } from '../src/utils/logger'

const DEMO_WEBHOOK_SECRET = 'demo-local-only-webhook-secret'
const DEMO_BOT_LOGIN = 'codereview-bot[bot]'
const BASE_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const SHA_A = '1111111111111111111111111111111111111111'
const SHA_B = '2222222222222222222222222222222222222222'
const SHA_C = '3333333333333333333333333333333333333333'
const SHA_D = '4444444444444444444444444444444444444444'
const SHA_E = '5555555555555555555555555555555555555555'
const SHA_F = '6666666666666666666666666666666666666666'
const SHA_G = '7777777777777777777777777777777777777777'
const SHA_H = '8888888888888888888888888888888888888888'
const SHA_I = '9999999999999999999999999999999999999999'
const SHA_J = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

interface RecordedReview {
  target: PullRequestTarget
  review: CreateReviewInput
}

interface HttpResult {
  status: number
  body: Record<string, unknown>
}

function signPayload(rawBody: Buffer, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`
}

function buildPrPayload(
  pullNumber: number,
  headSha: string,
  action: 'opened' | 'synchronize' = 'opened'
) {
  return JSON.stringify({
    action,
    pull_request: {
      number: pullNumber,
      state: 'open',
      draft: false,
      head: { sha: headSha },
      base: { sha: BASE_SHA },
    },
    repository: {
      name: 'sample-service',
      owner: { login: 'acme-demo' },
    },
    installation: { id: 42 },
  })
}

function postWebhook(
  port: number,
  body: string,
  headers: {
    signature?: string
    event?: string
    deliveryId?: string
    contentType?: string
  }
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/webhook',
        method: 'POST',
        headers: {
          'Content-Type': headers.contentType ?? 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...(headers.signature ? { 'X-Hub-Signature-256': headers.signature } : {}),
          ...(headers.event ? { 'X-GitHub-Event': headers.event } : {}),
          ...(headers.deliveryId ? { 'X-GitHub-Delivery': headers.deliveryId } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(chunk as Buffer))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode ?? 0,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          })
        })
      }
    )
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

function makeEnvelope(
  score: number,
  summary: string,
  issues: Array<{
    file: string
    startLine: number
    endLine: number
    category: 'security' | 'bug' | 'performance' | 'quality' | 'dependency' | 'other'
    severity: 'critical' | 'warning' | 'suggestion'
    description: string
    impact: string
    suggestion: string
  }>
) {
  return {
    choices: [
      {
        message: {
          content: JSON.stringify({ score, summary, issues }),
        },
      },
    ],
  }
}

const SQL_PATCH = [
  '@@ -10,1 +10,3 @@',
  ' export async function getUser(db: any, id: string) {',
  '+  const query = `SELECT * FROM users WHERE id = \'${id}\'`',
  '+  return db.query(query)',
].join('\n')

const CLEAN_PATCH = [
  '@@ -0,0 +1,5 @@',
  '+export function clamp(value: number, min: number, max: number): number {',
  '+  if (!Number.isFinite(value) || min > max) {',
  "+    throw new RangeError('Invalid clamp bounds')",
  '+  }',
  '+  return Math.min(max, Math.max(min, value))',
  '+}',
].join('\n')

async function runDemo(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codereview-bot-demo-'))
  const storePath = path.join(tempDir, 'jobs.json')
  let clockMs = Date.parse('2026-01-15T10:00:00.000Z')
  const logger = createLogger({ silent: true })

  const limits = createDefaultLimits({
    maxAttempts: 3,
    baseBackoffMs: 25,
    maxBackoffMs: 100,
    jobLeaseMs: 1_000,
    jobTimeoutMs: 5_000,
    pollIntervalMs: 50,
  })

  const prState = new Map<number, PullRequestMetadata>()
  const postedReviews: RecordedReview[] = []
  const existingReviews = new Map<number, ExistingReview[]>()
  const aiAttempts = new Map<string, number>()

  let currentPrUnderAnalysis = 0

  const getFilesForPr = (prNum: number) => {
    if (prNum === 108) {
      return [
        { filename: 'src/handler.ts', status: 'modified', additions: 2, deletions: 0, patch: SQL_PATCH },
        { filename: 'assets/banner.png', status: 'added', additions: 0, deletions: 0, patch: undefined },
        { filename: 'generated/schema.json', status: 'modified', additions: 1200, deletions: 400, patch: undefined },
      ]
    }
    if (prNum === 109) {
      return [{ filename: 'src/clamp.ts', status: 'added', additions: 5, deletions: 0, patch: CLEAN_PATCH }]
    }
    return [{ filename: 'src/handler.ts', status: 'modified', additions: 2, deletions: 0, patch: SQL_PATCH }]
  }

  const github: GitHubProvider = {
    async getPullRequest(target): Promise<PullRequestMetadata> {
      const meta = prState.get(target.pullNumber)
      if (!meta) {
        throw new PermanentError('PR not found', { code: 'NOT_FOUND', statusCode: 404 })
      }
      currentPrUnderAnalysis = target.pullNumber
      return { ...meta }
    },
    async compareRevisions(target, baseSha, headSha) {
      return {
        files: getFilesForPr(target.pullNumber),
        baseSha,
        headSha,
        totalCommits: 1,
        snapshotVerified: true,
        truncated: false,
        missingPatchFiles: [],
      }
    },
    async listPullRequestFiles(target): Promise<ListFilesResult> {
      return {
        files: getFilesForPr(target.pullNumber),
        pagesFetched: 1,
        truncated: false,
        revisionConsistent: true,
      }
    },
    async listPullRequestReviews(target) {
      const reviews = existingReviews.get(target.pullNumber) ?? []
      return { reviews, pagesFetched: 1, complete: true }
    },
    async createPullRequestReview(target, review): Promise<{ id?: number }> {
      postedReviews.push({ target, review })
      const list = existingReviews.get(target.pullNumber) ?? []
      list.push({
        id: list.length + 1,
        body: review.body,
        commitId: review.commitId,
        userLogin: DEMO_BOT_LOGIN,
      })
      existingReviews.set(target.pullNumber, list)
      return { id: list.length }
    },
  }

  const analyzer: AnalysisProvider = {
    async analyze() {
      const key = `pr-${currentPrUnderAnalysis}`
      const attempt = (aiAttempts.get(key) ?? 0) + 1
      aiAttempts.set(key, attempt)

      if (currentPrUnderAnalysis === 101) {
        return parseAndValidateAnalysisResponse(
          makeEnvelope(4.0, 'One critical SQL injection issue detected.', [
            {
              file: 'src/handler.ts',
              startLine: 11,
              endLine: 12,
              category: 'security',
              severity: 'critical',
              description: 'User input is interpolated directly into a raw SQL query.',
              impact: 'Allows SQL injection to expose or alter unauthorized records.',
              suggestion: 'Use parameterized placeholders instead of string interpolation.',
            },
          ])
        )
      }
      if (currentPrUnderAnalysis === 102) {
        if (attempt === 1) {
          throw new TransientError('OpenRouter API rate limited (HTTP 429)', {
            code: 'RATE_LIMITED',
            statusCode: 429,
            retryAfterMs: 40,
          })
        }
        return parseAndValidateAnalysisResponse(
          makeEnvelope(8.5, 'Recovered cleanly after transient rate limit.', [])
        )
      }
      if (currentPrUnderAnalysis === 103) {
        throw new PermanentError('Invalid OPENROUTER_API_KEY', {
          code: 'UNAUTHORIZED',
          statusCode: 401,
        })
      }
      if (currentPrUnderAnalysis === 104) {
        return parseAndValidateAnalysisResponse(
          makeEnvelope(9.0, 'Recovered cleanly after simulated interruption.', [])
        )
      }
      if (currentPrUnderAnalysis === 105) {
        return parseAndValidateAnalysisResponse({
          choices: [{ message: { content: '{"score":"very high","issues":"not-an-array"}' } }],
        })
      }
      if (currentPrUnderAnalysis === 106) {
        // Simulate another commit pushed while AI analysis was in flight.
        prState.set(106, { number: 106, state: 'open', headSha: SHA_G, baseSha: BASE_SHA, draft: false })
        return parseAndValidateAnalysisResponse(
          makeEnvelope(7.8, 'Analysis for older commit.', [])
        )
      }
      if (currentPrUnderAnalysis === 107) {
        // Simulate model inventing a nonexistent file and an unseen line number.
        return parseAndValidateAnalysisResponse(
          makeEnvelope(5.5, 'Contains two ungrounded references.', [
            {
              file: 'src/does-not-exist.ts',
              startLine: 10,
              endLine: 12,
              category: 'bug',
              severity: 'warning',
              description: 'Invented file finding.',
              impact: 'None — should be rejected.',
              suggestion: 'Verify file exists.',
            },
            {
              file: 'src/handler.ts',
              startLine: 99,
              endLine: 101,
              category: 'bug',
              severity: 'warning',
              description: 'Invented line finding outside diff hunk.',
              impact: 'None — should be rejected.',
              suggestion: 'Verify line range.',
            },
          ])
        )
      }
      if (currentPrUnderAnalysis === 108) {
        return parseAndValidateAnalysisResponse(
          makeEnvelope(7.0, 'Analyzed text diff; binary and missing-patch files disclosed.', [])
        )
      }
      if (currentPrUnderAnalysis === 109) {
        return parseAndValidateAnalysisResponse(
          makeEnvelope(9.5, 'Clean pure helper with explicit bounds validation.', [])
        )
      }
      throw new PermanentError(`Unexpected PR #${currentPrUnderAnalysis}`)
    },
  }

  const store = new FileJobStore({ filePath: storePath, maxQueueDepth: 20, maxStoredJobs: 100 })
  await store.init()

  const worker = new ReviewWorker({
    store,
    github,
    analyzer,
    limits,
    logger,
    botLogin: DEMO_BOT_LOGIN,
    workerId: 'demo-worker-1',
    now: () => clockMs,
    random: () => 0.5,
  })

  const app = createApp({
    webhookSecret: DEMO_WEBHOOK_SECRET,
    maxWebhookBodyBytes: limits.maxWebhookBodyBytes,
    maxAttempts: limits.maxAttempts,
    store,
    logger,
    now: () => clockMs,
  })

  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const address = server.address()
  assert(address && typeof address === 'object')
  const port = address.port

  const results: Array<{ scenario: string; detail: string }> = []

  try {
    // 1. Evidence-linked successful event processing
    prState.set(101, { number: 101, state: 'open', headSha: SHA_A, baseSha: BASE_SHA, draft: false })
    const body1 = buildPrPayload(101, SHA_A)
    const res1 = await postWebhook(port, body1, {
      signature: signPayload(Buffer.from(body1), DEMO_WEBHOOK_SECRET),
      event: 'pull_request',
      deliveryId: 'demo-deliv-001',
    })
    assert.equal(res1.status, 202)
    await worker.processOnce()
    const job1 = await store.getByDeliveryId('demo-deliv-001')
    assert.equal(job1?.status, 'succeeded')
    assert.equal(job1?.coverage?.status, 'full_supported_input')
    assert.equal(postedReviews[0].review.commitId, SHA_A)
    assert.equal(postedReviews[0].review.event, 'COMMENT')
    assert(
      postedReviews[0].review.body.includes(
        `https://github.com/acme-demo/sample-service/blob/${SHA_A}/src/handler.ts#L11-L12`
      )
    )
    results.push({
      scenario: '1. Evidence-linked advisory review',
      detail: `HTTP ${res1.status} -> ${job1?.status}, event=COMMENT, coverage=${job1?.coverage?.status}, link=src/handler.ts#L11-L12`,
    })

    // 2. Duplicate delivery deduplication
    const res2 = await postWebhook(port, body1, {
      signature: signPayload(Buffer.from(body1), DEMO_WEBHOOK_SECRET),
      event: 'pull_request',
      deliveryId: 'demo-deliv-001',
    })
    assert.equal(res2.status, 200)
    assert.equal(res2.body.duplicate, true)
    assert.equal(postedReviews.length, 1)
    results.push({
      scenario: '2. Duplicate delivery deduplication',
      detail: `HTTP ${res2.status} duplicate=true, same jobId=${String(res2.body.jobId)}`,
    })

    // 3. Invalid signature rejection
    const res3 = await postWebhook(port, body1, {
      signature: signPayload(Buffer.from(body1), 'wrong-secret'),
      event: 'pull_request',
      deliveryId: 'demo-deliv-003',
    })
    assert.equal(res3.status, 401)
    results.push({
      scenario: '3. Invalid signature rejection',
      detail: `HTTP ${res3.status} rejected before JSON parsing or queueing`,
    })

    // 4. Malformed event rejection
    const badBody = '{"action":"opened","broken":'
    const res4a = await postWebhook(port, badBody, {
      signature: signPayload(Buffer.from(badBody), DEMO_WEBHOOK_SECRET),
      event: 'pull_request',
      deliveryId: 'demo-deliv-004a',
    })
    const invalidSchemaBody = JSON.stringify({ action: 'opened', pull_request: { number: -5 } })
    const res4b = await postWebhook(port, invalidSchemaBody, {
      signature: signPayload(Buffer.from(invalidSchemaBody), DEMO_WEBHOOK_SECRET),
      event: 'pull_request',
      deliveryId: 'demo-deliv-004b',
    })
    assert.equal(res4a.status, 400)
    assert.equal(res4b.status, 400)
    results.push({
      scenario: '4. Malformed event rejection',
      detail: `Malformed JSON -> HTTP ${res4a.status}; invalid schema -> HTTP ${res4b.status}`,
    })

    // 5. Transient provider failure and bounded recovery
    prState.set(102, { number: 102, state: 'open', headSha: SHA_B, baseSha: BASE_SHA, draft: false })
    const body5 = buildPrPayload(102, SHA_B)
    await postWebhook(port, body5, {
      signature: signPayload(Buffer.from(body5), DEMO_WEBHOOK_SECRET),
      event: 'pull_request',
      deliveryId: 'demo-deliv-005',
    })
    await worker.processOnce()
    const midJob5 = await store.getByDeliveryId('demo-deliv-005')
    assert.equal(midJob5?.status, 'pending')
    clockMs = midJob5.nextRunAt
    await worker.processOnce()
    const finalJob5 = await store.getByDeliveryId('demo-deliv-005')
    assert.equal(finalJob5?.status, 'succeeded')
    results.push({
      scenario: '5. Transient failure & bounded recovery',
      detail: `Attempt 1 hit ${midJob5.lastErrorCode} -> Attempt 2 ${finalJob5.status}`,
    })

    // 6. Permanent failure
    prState.set(103, { number: 103, state: 'open', headSha: SHA_C, baseSha: BASE_SHA, draft: false })
    const body6 = buildPrPayload(103, SHA_C)
    await postWebhook(port, body6, {
      signature: signPayload(Buffer.from(body6), DEMO_WEBHOOK_SECRET),
      event: 'pull_request',
      deliveryId: 'demo-deliv-006',
    })
    await worker.processOnce()
    const job6 = await store.getByDeliveryId('demo-deliv-006')
    assert.equal(job6?.status, 'failed')
    assert.equal(job6?.attempts, 1)
    results.push({
      scenario: '6. Permanent failure',
      detail: `Stopped after 1 attempt: status=${job6?.status}, code=${job6?.lastErrorCode}`,
    })

    // 7. Interrupted process & lease recovery
    prState.set(104, { number: 104, state: 'open', headSha: SHA_D, baseSha: BASE_SHA, draft: false })
    const body7 = buildPrPayload(104, SHA_D)
    await postWebhook(port, body7, {
      signature: signPayload(Buffer.from(body7), DEMO_WEBHOOK_SECRET),
      event: 'pull_request',
      deliveryId: 'demo-deliv-007',
    })
    await store.claimNext('crashed-worker', limits.jobLeaseMs, clockMs)
    const restartedStore = new FileJobStore({ filePath: storePath, maxQueueDepth: 20, maxStoredJobs: 100 })
    await restartedStore.init()
    const restartedWorker = new ReviewWorker({
      store: restartedStore,
      github,
      analyzer,
      limits,
      logger,
      botLogin: DEMO_BOT_LOGIN,
      workerId: 'recovery-worker-2',
      now: () => clockMs + limits.jobLeaseMs + 100,
      random: () => 0.5,
    })
    await restartedWorker.processOnce()
    const recoveredJob = await restartedStore.getByDeliveryId('demo-deliv-007')
    assert.equal(recoveredJob?.status, 'succeeded')
    assert.equal(recoveredJob?.reclaimedCount, 1)
    results.push({
      scenario: '7. Interrupted process & lease recovery',
      detail: `reclaimedCount=${recoveredJob?.reclaimedCount}, attempts=${recoveredJob?.attempts}, status=${recoveredJob?.status}`,
    })
    await store.init()

    // 8. Malformed AI response
    prState.set(105, { number: 105, state: 'open', headSha: SHA_E, baseSha: BASE_SHA, draft: false })
    const body8 = buildPrPayload(105, SHA_E)
    await postWebhook(port, body8, {
      signature: signPayload(Buffer.from(body8), DEMO_WEBHOOK_SECRET),
      event: 'pull_request',
      deliveryId: 'demo-deliv-008',
    })
    await worker.processOnce()
    const job8 = await store.getByDeliveryId('demo-deliv-008')
    assert.equal(job8?.status, 'failed')
    assert.equal(job8?.lastErrorCode, 'INVALID_AI_RESPONSE')
    results.push({
      scenario: '8. Malformed AI response',
      detail: `status=${job8?.status}, code=${job8?.lastErrorCode}, review posted=false`,
    })

    // 9. PR head changed before review post
    prState.set(106, { number: 106, state: 'open', headSha: SHA_F, baseSha: BASE_SHA, draft: false })
    const body9 = buildPrPayload(106, SHA_F)
    await postWebhook(port, body9, {
      signature: signPayload(Buffer.from(body9), DEMO_WEBHOOK_SECRET),
      event: 'pull_request',
      deliveryId: 'demo-deliv-009',
    })
    await worker.processOnce()
    const job9 = await store.getByDeliveryId('demo-deliv-009')
    assert.equal(job9?.status, 'stale_skipped')
    assert.equal(job9?.outcome, 'stale_head_before_post')
    results.push({
      scenario: '9. Stale revision handling',
      detail: `Expected ${SHA_F.slice(0, 7)}, observed ${SHA_G.slice(0, 7)} -> ${job9?.status} (${job9?.outcome})`,
    })

    // 10. Rejection of invented file and line references
    prState.set(107, { number: 107, state: 'open', headSha: SHA_H, baseSha: BASE_SHA, draft: false })
    const body10 = buildPrPayload(107, SHA_H)
    await postWebhook(port, body10, {
      signature: signPayload(Buffer.from(body10), DEMO_WEBHOOK_SECRET),
      event: 'pull_request',
      deliveryId: 'demo-deliv-010',
    })
    await worker.processOnce()
    const job10 = await store.getByDeliveryId('demo-deliv-010')
    assert.equal(job10?.issuesCount, 0)
    assert.equal(job10?.rejectedFindingsCount, 2)
    assert.equal(job10?.coverage?.status, 'partial')
    const review10 = postedReviews.find((r) => r.target.pullNumber === 107)!
    assert(!review10.review.body.includes('src/does-not-exist.ts'))
    assert(review10.review.body.includes('Rejected ungrounded references:** 2'))
    results.push({
      scenario: '10. Invented file/line reference rejection',
      detail: `accepted=0, rejected=${job10?.rejectedFindingsCount} (unknown_file: 1, unseen_line: 1), coverage=${job10?.coverage?.status}`,
    })

    // 11. Partial coverage disclosure (binary + missing textual patch)
    prState.set(108, { number: 108, state: 'open', headSha: SHA_I, baseSha: BASE_SHA, draft: false })
    const body11 = buildPrPayload(108, SHA_I)
    await postWebhook(port, body11, {
      signature: signPayload(Buffer.from(body11), DEMO_WEBHOOK_SECRET),
      event: 'pull_request',
      deliveryId: 'demo-deliv-011',
    })
    await worker.processOnce()
    const job11 = await store.getByDeliveryId('demo-deliv-011')
    assert.equal(job11?.coverage?.status, 'partial')
    assert.equal(job11?.coverage?.binaryFiles.length, 1)
    assert.equal(job11?.coverage?.missingPatchFiles.length, 1)
    results.push({
      scenario: '11. Partial coverage disclosure',
      detail: `discovered=${job11?.coverage?.totalFilesDiscovered}, included=${job11?.coverage?.filesIncluded.length}, binary=1, missingPatch=1, status=${job11?.coverage?.status}`,
    })

    // 12. Clean control fixture (zero findings, non-guarantee wording)
    prState.set(109, { number: 109, state: 'open', headSha: SHA_J, baseSha: BASE_SHA, draft: false })
    const body12 = buildPrPayload(109, SHA_J)
    await postWebhook(port, body12, {
      signature: signPayload(Buffer.from(body12), DEMO_WEBHOOK_SECRET),
      event: 'pull_request',
      deliveryId: 'demo-deliv-012',
    })
    await worker.processOnce()
    const job12 = await store.getByDeliveryId('demo-deliv-012')
    assert.equal(job12?.issuesCount, 0)
    assert.equal(job12?.coverage?.status, 'full_supported_input')
    const review12 = postedReviews.find((r) => r.target.pullNumber === 109)!
    assert(review12.review.body.includes('not proof that the change is defect-free'))
    results.push({
      scenario: '12. Clean control handling',
      detail: `findings=0, coverage=${job12?.coverage?.status}, explicit non-guarantee notice included`,
    })

    console.log('CodeReview Bot — Deterministic Offline Demonstration')
    console.log('====================================================')
    for (const item of results) {
      console.log(`[PASS] ${item.scenario}: ${item.detail}`)
    }
    console.log('----------------------------------------------------')
    console.log(
      `Summary: ${results.length}/${results.length} scenarios passed | reviews posted: ${postedReviews.length} (expected 6: PR #101, #102, #104, #107, #108, #109)`
    )
    console.log('\nSample Rendered Review (PR #101):')
    console.log('----------------------------------------------------')
    console.log(postedReviews[0].review.body)
    console.log('----------------------------------------------------')
    console.log('Run "npm run eval" for deterministic benchmark evaluation output.')
    assert.equal(postedReviews.length, 6)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

runDemo().catch((err) => {
  console.error('Offline demonstration failed:', err)
  process.exit(1)
})
