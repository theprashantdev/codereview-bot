import fs from 'fs'
import os from 'os'
import path from 'path'
import { PermanentError, QueueFullError } from '../src/errors'
import { computeLogicalReviewKey } from '../src/queue/identity'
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
    jest.restoreAllMocks()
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

  it('does not leave failed initial enqueue visible in memory, indexes, or duplicate detection', async () => {
    const store = new FileJobStore({ filePath })
    await store.init()

    const input = makeInput('deliv-fail-1', 11, { baseSha: BASE_A, policyVersion: 'v1' })
    const { logicalKey } = computeLogicalReviewKey({
      installationId: input.installationId,
      owner: input.owner,
      repo: input.repo,
      pullNumber: input.pullNumber,
      headSha: input.expectedHeadSha,
      baseSha: input.baseSha,
      policyVersion: input.policyVersion,
    })

    const origOpen = fs.promises.open
    let failCount = 1
    jest.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      if (failCount > 0) {
        failCount -= 1
        const err = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException
        err.code = 'ENOSPC'
        throw err
      }
      return origOpen.apply(fs.promises, args)
    })

    await expect(store.enqueue(input, 1000)).rejects.toMatchObject({
      code: 'PERSISTENCE_ERROR',
    })

    // Neither jobs nor indexes may reflect the uncommitted enqueue.
    expect(await store.listJobs()).toEqual([])
    expect(await store.getByDeliveryId('deliv-fail-1')).toBeNull()
    expect(await store.getByLogicalKey(logicalKey)).toBeNull()
    expect(await store.getStats()).toMatchObject({ total: 0, pending: 0, active: 0 })
    expect(await store.claimNext('w1', 500, 1001)).toBeNull()

    // No orphaned temporary files remain.
    expect(fs.readdirSync(tmpDir)).toEqual(['jobs.json'])

    // Same delivery ID after recovery must be accepted as new (no false duplicate acceptance).
    const retrySame = await store.enqueue(input, 1002)
    expect(retrySame.created).toBe(true)
    expect(retrySame.duplicateReason).toBeUndefined()

    // Restarted store observes the exact same committed state.
    const reopened = new FileJobStore({ filePath })
    await reopened.init()
    expect((await reopened.getByDeliveryId('deliv-fail-1'))?.jobId).toBe(retrySame.job.jobId)
    expect((await reopened.getByLogicalKey(logicalKey))?.jobId).toBe(retrySame.job.jobId)
  })

  it('allows redelivery with a different deliveryId and same logical key after failed initial persistence', async () => {
    const store = new FileJobStore({ filePath })
    await store.init()

    const firstInput = makeInput('deliv-log-fail-1', 12, { baseSha: BASE_A, policyVersion: 'v1' })
    const secondInput = makeInput('deliv-log-fail-2', 12, { baseSha: BASE_A, policyVersion: 'v1' })
    const origOpen = fs.promises.open
    let shouldFail = true
    jest.spyOn(fs.promises, 'open').mockImplementation(async (target, ...rest) => {
      if (shouldFail && typeof target === 'string' && target.endsWith('.tmp')) {
        shouldFail = false
        const handle = await origOpen.call(fs.promises, target, ...rest)
        handle.sync = async () => {
          const err = new Error('EIO: fsync failed') as NodeJS.ErrnoException
          err.code = 'EIO'
          throw err
        }
        return handle
      }
      return origOpen.call(fs.promises, target, ...rest)
    })

    await expect(store.enqueue(firstInput, 1000)).rejects.toMatchObject({
      code: 'PERSISTENCE_ERROR',
    })
    expect(fs.readdirSync(tmpDir)).toEqual(['jobs.json'])

    // Distinct delivery ID targeting the same logical revision must be created, not falsely deduplicated.
    const retryDiff = await store.enqueue(secondInput, 1001)
    expect(retryDiff.created).toBe(true)
    expect(await store.getByDeliveryId('deliv-log-fail-1')).toBeNull()
    expect((await store.getByDeliveryId('deliv-log-fail-2'))?.jobId).toBe(retryDiff.job.jobId)
  })

  it('does not pollute seenDeliveries or prune existing entries when persistence fails', async () => {
    const store = new FileJobStore({ filePath, maxStoredJobs: 1 })
    await store.init()

    // Seed one terminal job that would be pruned if a second job succeeded.
    const first = await store.enqueue(makeInput('deliv-seed', 1, { baseSha: BASE_A }), 100)
    const claimed = await store.claimNext('w1', 500, 100)
    await store.markSucceeded(claimed!.jobId, 'w1', { outcome: 'review_posted' }, 110)

    const origOpen = fs.promises.open
    let failCount = 2
    jest.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      if (failCount > 0) {
        failCount -= 1
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      }
      return origOpen.apply(fs.promises, args)
    })

    // 1) Failed logical-key duplicate persistence must not record seenDeliveries in memory.
    await expect(
      store.enqueue(makeInput('deliv-seed-alias', 1, { baseSha: BASE_A }), 120)
    ).rejects.toMatchObject({ code: 'PERSISTENCE_ERROR' })

    // 2) Failed new-job persistence must not prune deliv-seed.
    await expect(
      store.enqueue(makeInput('deliv-new-fail', 2, { baseSha: BASE_B }), 130)
    ).rejects.toMatchObject({ code: 'PERSISTENCE_ERROR' })

    expect((await store.getByDeliveryId('deliv-seed'))?.jobId).toBe(first.job.jobId)
    expect(await store.getByDeliveryId('deliv-seed-alias')).toBeNull()
    expect(await store.getByDeliveryId('deliv-new-fail')).toBeNull()

    // Once storage recovers, deliv-seed-alias is deduplicated by logical_key (not delivery_id).
    const aliasRetry = await store.enqueue(
      makeInput('deliv-seed-alias', 1, { baseSha: BASE_A }),
      140
    )
    expect(aliasRetry.created).toBe(false)
    expect(aliasRetry.duplicateReason).toBe('logical_key')
    expect(aliasRetry.job.jobId).toBe(first.job.jobId)

    const reopened = new FileJobStore({ filePath, maxStoredJobs: 1 })
    await reopened.init()
    expect((await reopened.getByDeliveryId('deliv-seed-alias'))?.jobId).toBe(first.job.jobId)
    expect((await reopened.getByDeliveryId('deliv-seed'))?.jobId).toBe(first.job.jobId)
  })

  it('reloads committed disk state conservatively when rename throws after replacing the file', async () => {
    const store = new FileJobStore({ filePath })
    await store.init()

    const origRename = fs.promises.rename
    jest.spyOn(fs.promises, 'rename').mockImplementationOnce(async (oldPath, newPath) => {
      await origRename.call(fs.promises, oldPath, newPath)
      throw Object.assign(new Error('EIO after durable replace'), { code: 'EIO' })
    })

    const input = makeInput('deliv-ambig-committed', 21, { baseSha: BASE_A })
    await expect(store.enqueue(input, 1000)).rejects.toMatchObject({
      code: 'PERSISTENCE_ERROR',
    })

    // Next call must reload from disk and observe the durably committed job instead of rolling back.
    const loaded = await store.getByDeliveryId('deliv-ambig-committed')
    expect(loaded).not.toBeNull()
    expect(loaded?.status).toBe('pending')

    const redelivery = await store.enqueue(input, 1001)
    expect(redelivery.created).toBe(false)
    expect(redelivery.duplicateReason).toBe('delivery_id')
    expect(redelivery.job.jobId).toBe(loaded?.jobId)

    const reopened = new FileJobStore({ filePath })
    await reopened.init()
    expect((await reopened.getByDeliveryId('deliv-ambig-committed'))?.jobId).toBe(loaded?.jobId)
  })

  it('reloads old disk state when rename throws without replacing the file', async () => {
    const store = new FileJobStore({ filePath })
    await store.init()

    jest
      .spyOn(fs.promises, 'rename')
      .mockRejectedValueOnce(Object.assign(new Error('EXDEV before replace'), { code: 'EXDEV' }))

    const input = makeInput('deliv-ambig-uncommitted', 22, { baseSha: BASE_A })
    await expect(store.enqueue(input, 1000)).rejects.toMatchObject({
      code: 'PERSISTENCE_ERROR',
    })

    expect(await store.getByDeliveryId('deliv-ambig-uncommitted')).toBeNull()
    expect(fs.readdirSync(tmpDir)).toEqual(['jobs.json'])

    const redelivery = await store.enqueue(input, 1001)
    expect(redelivery.created).toBe(true)

    const reopened = new FileJobStore({ filePath })
    await reopened.init()
    expect((await reopened.getByDeliveryId('deliv-ambig-uncommitted'))?.jobId).toBe(
      redelivery.job.jobId
    )
  })

  it('fails closed if store file disappears after an ambiguous rename on a previously committed store', async () => {
    const store = new FileJobStore({ filePath })
    await store.init()
    await store.enqueue(makeInput('deliv-existing', 1), 100)

    jest
      .spyOn(fs.promises, 'rename')
      .mockImplementationOnce(async (oldPath, newPath) => {
        await fs.promises.unlink(newPath)
        await fs.promises.unlink(oldPath)
        throw Object.assign(new Error('EIO'), { code: 'EIO' })
      })

    await expect(store.enqueue(makeInput('deliv-second', 2), 200)).rejects.toMatchObject({
      code: 'PERSISTENCE_ERROR',
    })

    // Must not silently recreate an empty store file and erase history.
    await expect(store.getByDeliveryId('deliv-existing')).rejects.toMatchObject({
      code: 'PERSISTENCE_ERROR',
    })
    expect(fs.existsSync(filePath)).toBe(false)
  })

  it('preserves memory-to-disk consistency when any state-changing transition fails to persist', async () => {
    const store = new FileJobStore({ filePath, maxStoredJobs: 1 })
    await store.init()

    const origOpen = fs.promises.open
    let failNext = false
    jest.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      if (failNext) {
        failNext = false
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      }
      return origOpen.apply(fs.promises, args)
    })

    const assertUnchanged = async (jobId: string, expected: NonNullable<Awaited<ReturnType<FileJobStore['getJob']>>>) => {
      const inMem = await store.getJob(jobId)
      const reopened = new FileJobStore({ filePath, maxStoredJobs: 1 })
      await reopened.init()
      const onDisk = await reopened.getJob(jobId)
      expect(inMem).toEqual(expected)
      expect(onDisk).toEqual(expected)
    }

    const { job } = await store.enqueue(makeInput('deliv-transitions', 1), 1000)
    const beforeClaim = (await store.getJob(job.jobId))!

    // claimNext failure
    failNext = true
    await expect(store.claimNext('w1', 500, 1000)).rejects.toMatchObject({
      code: 'PERSISTENCE_ERROR',
    })
    await assertUnchanged(job.jobId, beforeClaim)

    // Succeed claimNext
    const claimed = await store.claimNext('w1', 500, 1000)
    expect(claimed?.status).toBe('processing')
    const afterClaim = (await store.getJob(job.jobId))!

    // heartbeat failure
    failNext = true
    await expect(store.heartbeat(job.jobId, 'w1', 900, 1100)).rejects.toMatchObject({
      code: 'PERSISTENCE_ERROR',
    })
    await assertUnchanged(job.jobId, afterClaim)

    // markPostIntent failure
    failNext = true
    await expect(
      store.markPostIntent(job.jobId, 'w1', { postMarker: '<!-- m -->', score: 9 }, 1150)
    ).rejects.toMatchObject({ code: 'PERSISTENCE_ERROR' })
    await assertUnchanged(job.jobId, afterClaim)

    // reclaimExpiredLeases failure
    failNext = true
    await expect(store.reclaimExpiredLeases(2000)).rejects.toMatchObject({
      code: 'PERSISTENCE_ERROR',
    })
    await assertUnchanged(job.jobId, afterClaim)

    // scheduleRetry failure
    failNext = true
    await expect(
      store.scheduleRetry(
        job.jobId,
        'w1',
        { nextRunAt: 3000, errorCode: 'TIMEOUT', errorMessage: 'boom' },
        1200
      )
    ).rejects.toMatchObject({ code: 'PERSISTENCE_ERROR' })
    await assertUnchanged(job.jobId, afterClaim)

    // markSucceeded failure
    failNext = true
    await expect(
      store.markSucceeded(job.jobId, 'w1', { outcome: 'review_posted', remoteReviewId: 99 }, 1250)
    ).rejects.toMatchObject({ code: 'PERSISTENCE_ERROR' })
    await assertUnchanged(job.jobId, afterClaim)

    // markStaleSkipped failure
    failNext = true
    await expect(
      store.markStaleSkipped(
        job.jobId,
        'w1',
        { outcome: 'stale_head_before_post', reason: 'head moved' },
        1260
      )
    ).rejects.toMatchObject({ code: 'PERSISTENCE_ERROR' })
    await assertUnchanged(job.jobId, afterClaim)

    // markFailed failure
    failNext = true
    await expect(
      store.markFailed(
        job.jobId,
        'w1',
        { errorCode: 'UNPROCESSABLE', errorMessage: 'rejected', postStatus: 'rejected' },
        1270
      )
    ).rejects.toMatchObject({ code: 'PERSISTENCE_ERROR' })
    await assertUnchanged(job.jobId, afterClaim)

    // markPostUncertain failure
    failNext = true
    await expect(
      store.markPostUncertain(
        job.jobId,
        'w1',
        { errorCode: 'TIMEOUT', errorMessage: 'lost response' },
        1280
      )
    ).rejects.toMatchObject({ code: 'PERSISTENCE_ERROR' })
    await assertUnchanged(job.jobId, afterClaim)

    // Transition to uncertain cleanly, then fail reconciliation methods.
    expect(
      await store.markPostUncertain(
        job.jobId,
        'w1',
        { errorCode: 'TIMEOUT', errorMessage: 'lost response' },
        1300
      )
    ).toBe(true)
    const afterUncertain = (await store.getJob(job.jobId))!

    failNext = true
    await expect(
      store.recordUncertainReconciliation(job.jobId, 'checked once', 1350)
    ).rejects.toMatchObject({ code: 'PERSISTENCE_ERROR' })
    await assertUnchanged(job.jobId, afterUncertain)

    failNext = true
    await expect(
      store.resolveUncertainAsSucceeded(job.jobId, { remoteReviewId: 777, note: 'found' }, 1400)
    ).rejects.toMatchObject({ code: 'PERSISTENCE_ERROR' })
    await assertUnchanged(job.jobId, afterUncertain)
  })

  it('rejects malformed index records in persisted store files and deep-clones nested job fields', async () => {
    fs.writeFileSync(
      filePath,
      JSON.stringify({ version: 1, jobs: [], seenDeliveries: [], seenLogicalKeys: {} }),
      'utf8'
    )
    const badArray = new FileJobStore({ filePath })
    await expect(badArray.init()).rejects.toBeInstanceOf(PermanentError)

    fs.writeFileSync(
      filePath,
      JSON.stringify({ version: 1, jobs: [], seenDeliveries: { d1: 123 }, seenLogicalKeys: {} }),
      'utf8'
    )
    const badValue = new FileJobStore({ filePath })
    await expect(badValue.init()).rejects.toBeInstanceOf(PermanentError)

    fs.unlinkSync(filePath)
    const store = new FileJobStore({ filePath })
    await store.init()
    const { job } = await store.enqueue(makeInput('deliv-clone', 99), 1000)
    await store.claimNext('w1', 500, 1000)
    await store.markSucceeded(
      job.jobId,
      'w1',
      {
        outcome: 'review_posted',
        coverage: {
          status: 'full_supported_input',
          snapshotMode: 'immutable_compare',
          totalFilesDiscovered: 1,
          filesIncluded: ['src/a.ts'],
          filesExcluded: [],
          missingPatchFiles: [],
          binaryFiles: [],
          truncatedFiles: [],
          rejectedFindingsCount: 0,
          rejectedFindingsReasons: {},
          incompleteReasons: [],
        },
      },
      1010
    )

    const copy = await store.getJob(job.jobId)
    copy!.coverage!.filesIncluded.push('mutated.ts')
    expect((await store.getJob(job.jobId))?.coverage?.filesIncluded).toEqual(['src/a.ts'])
  })
})
