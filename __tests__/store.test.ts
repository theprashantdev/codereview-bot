import fs from 'fs'
import os from 'os'
import path from 'path'
import { PermanentError, QueueFullError } from '../src/errors'
import { FileJobStore } from '../src/queue/store'

const SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const BASE_A = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
const BASE_B = 'cccccccccccccccccccccccccccccccccccccccc'

function makeInput(
  deliveryId: string,
  pullNumber = 1,
  overrides: { baseSha?: string; policyVersion?: string; expectedHeadSha?: string } = {}
) {
  return {
    deliveryId,
    owner: 'acme',
    repo: 'service',
    pullNumber,
    expectedHeadSha: overrides.expectedHeadSha ?? SHA,
    baseSha: overrides.baseSha,
    installationId: 10,
    action: 'opened' as const,
    policyVersion: overrides.policyVersion ?? 'v1',
    maxAttempts: 2,
  }
}

describe('FileJobStore', () => {
  let tmpDir: string
  let filePath: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codereview-store-test-'))
    filePath = path.join(tmpDir, 'jobs.json')
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('persists jobs durably across reloads and deduplicates delivery IDs', async () => {
    const store1 = new FileJobStore({ filePath })
    await store1.init()

    const first = await store1.enqueue(makeInput('deliv-1'), 1000)
    expect(first.created).toBe(true)

    const dup = await store1.enqueue(makeInput('deliv-1'), 1001)
    expect(dup.created).toBe(false)
    expect(dup.duplicateReason).toBe('delivery_id')
    expect(dup.job.jobId).toBe(first.job.jobId)

    const store2 = new FileJobStore({ filePath })
    await store2.init()
    const loaded = await store2.getByDeliveryId('deliv-1')
    expect(loaded?.jobId).toBe(first.job.jobId)
    expect(loaded?.status).toBe('pending')
  })

  it('deduplicates concurrent submissions and distinct deliveries with identical logical identity', async () => {
    const store = new FileJobStore({ filePath })
    await store.init()

    const results = await Promise.all([
      store.enqueue(makeInput('deliv-a', 7, { baseSha: BASE_A, policyVersion: 'v1' }), 1000),
      store.enqueue(makeInput('deliv-b', 7, { baseSha: BASE_A, policyVersion: 'v1' }), 1000),
      store.enqueue(makeInput('deliv-c', 7, { baseSha: BASE_A, policyVersion: 'v1' }), 1000),
    ])

    const created = results.filter((r) => r.created)
    const duplicates = results.filter((r) => !r.created)
    expect(created).toHaveLength(1)
    expect(duplicates).toHaveLength(2)
    expect(duplicates.every((d) => d.duplicateReason === 'logical_key')).toBe(true)
    expect(duplicates.every((d) => d.job.jobId === created[0].job.jobId)).toBe(true)

    // Different base SHA or policy version forms a distinct logical review identity.
    const diffBase = await store.enqueue(
      makeInput('deliv-d', 7, { baseSha: BASE_B, policyVersion: 'v1' }),
      1001
    )
    const diffPolicy = await store.enqueue(
      makeInput('deliv-e', 7, { baseSha: BASE_A, policyVersion: 'v2' }),
      1002
    )
    expect(diffBase.created).toBe(true)
    expect(diffPolicy.created).toBe(true)
    expect(await store.listJobs()).toHaveLength(3)
  })

  it('enforces maxQueueDepth for new events while allowing duplicate delivery checks', async () => {
    const store = new FileJobStore({ filePath, maxQueueDepth: 1 })
    await store.init()

    await store.enqueue(makeInput('deliv-1', 1), 1000)
    const dup = await store.enqueue(makeInput('deliv-1', 1), 1001)
    expect(dup.created).toBe(false)

    await expect(store.enqueue(makeInput('deliv-2', 2), 1002)).rejects.toBeInstanceOf(QueueFullError)
  })

  it('reclaims expired leases safely, fences stale workers, and never requeues dispatching POSTs', async () => {
    const store = new FileJobStore({ filePath })
    await store.init()

    await store.enqueue(makeInput('deliv-crash', 1), 1000)
    const claimed1 = await store.claimNext('worker-a', 500, 1000)
    expect(claimed1?.attempts).toBe(1)

    const reclaimed1 = await store.reclaimExpiredLeases(1600)
    expect(reclaimed1).toHaveLength(1)
    expect(reclaimed1[0].status).toBe('pending')
    expect(reclaimed1[0].reclaimedCount).toBe(1)

    const claimed2 = await store.claimNext('worker-b', 500, 1600)
    expect(claimed2?.attempts).toBe(2)

    // Stale worker-a must not overwrite worker-b state
    expect(
      await store.markSucceeded(claimed1!.jobId, 'worker-a', { outcome: 'review_posted' }, 1700)
    ).toBe(false)

    // Persist POST intent; lease expiry MUST transition to uncertain instead of retrying or failing blindly.
    expect(
      await store.markPostIntent(
        claimed2!.jobId,
        'worker-b',
        { postMarker: '<!-- marker -->' },
        1750
      )
    ).toBe(true)

    const reclaimed2 = await store.reclaimExpiredLeases(2200)
    expect(reclaimed2[0].status).toBe('uncertain')
    expect(reclaimed2[0].postStatus).toBe('uncertain')
    expect(reclaimed2[0].lastErrorCode).toBe('POST_OUTCOME_UNCERTAIN')

    // Expired worker-b cannot overwrite uncertain job
    expect(
      await store.markSucceeded(claimed2!.jobId, 'worker-b', { outcome: 'review_posted' }, 2250)
    ).toBe(false)
    // Worker cannot re-claim an uncertain job
    expect(await store.claimNext('worker-c', 500, 2300)).toBeNull()
  })

  it('fails explicitly when store file is corrupted instead of silently overwriting', async () => {
    fs.writeFileSync(filePath, '{corrupted json', 'utf8')
    const store = new FileJobStore({ filePath })
    await expect(store.init()).rejects.toBeInstanceOf(PermanentError)
  })

  it('prunes oldest terminal jobs while never pruning uncertain jobs', async () => {
    const store = new FileJobStore({ filePath, maxStoredJobs: 2 })
    await store.init()

    // Job 1 becomes uncertain and must never be pruned
    await store.enqueue(makeInput('deliv-uncertain', 1), 100)
    const u = await store.claimNext('w1', 500, 100)
    await store.markPostUncertain(u!.jobId, 'w1', { errorCode: 'TIMEOUT', errorMessage: 'lost' }, 110)

    for (let i = 2; i <= 4; i += 1) {
      await store.enqueue(makeInput(`deliv-${i}`, i), i * 100)
      const job = await store.claimNext('w1', 500, i * 100)
      await store.markSucceeded(job!.jobId, 'w1', { outcome: 'review_posted' }, i * 100 + 10)
    }

    const jobs = await store.listJobs()
    expect(jobs.some((j) => j.deliveryId === 'deliv-uncertain')).toBe(true)
    expect(jobs.some((j) => j.deliveryId === 'deliv-4')).toBe(true)
    expect(jobs.some((j) => j.deliveryId === 'deliv-2')).toBe(false)
  })
})
