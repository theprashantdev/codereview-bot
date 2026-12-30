import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { PermanentError, QueueFullError } from '../errors'
import type { ReviewCoverage } from '../github/evidence'
import { computeLogicalReviewKey } from './identity'

export type JobStatus =
  | 'pending'
  | 'processing'
  | 'succeeded'
  | 'failed'
  | 'stale_skipped'
  | 'uncertain'

export type PostStatus = 'not_dispatched' | 'dispatching' | 'confirmed' | 'uncertain' | 'rejected'

export type SnapshotMode = 'immutable_compare' | 'mutable_files_checked'

export type JobOutcome =
  | 'review_posted'
  | 'reconciled_posted'
  | 'already_posted'
  | 'empty_diff'
  | 'stale_head_before_analysis'
  | 'stale_head_during_retrieval'
  | 'stale_head_before_post'
  | 'pr_closed_before_analysis'
  | 'pr_closed_before_post'
  | 'analysis_unavailable'
  | 'post_uncertain'
  | 'review_lookup_incomplete'
  | 'bot_identity_unavailable'

export interface ReviewJobInput {
  deliveryId: string
  owner: string
  repo: string
  pullNumber: number
  expectedHeadSha: string
  baseSha?: string
  installationId: number
  action: 'opened' | 'synchronize'
  policyVersion?: string
  maxAttempts: number
}

export interface ReviewJob extends ReviewJobInput {
  jobId: string
  policyVersion: string
  logicalKey: string
  logicalHash: string
  status: JobStatus
  postStatus: PostStatus
  postIntentAt?: number
  postMarker?: string
  remoteReviewId?: number
  snapshotMode?: SnapshotMode
  lastReconciledAt?: number
  lastReconciliationNote?: string
  attempts: number
  reclaimedCount: number
  createdAt: number
  updatedAt: number
  nextRunAt: number
  workerId?: string
  startedAt?: number
  leaseExpiresAt?: number
  finishedAt?: number
  lastError?: string
  lastErrorCode?: string
  outcome?: JobOutcome
  observedHeadSha?: string
  score?: number
  issuesCount?: number
  rejectedFindingsCount?: number
  coverage?: ReviewCoverage
  reviewEvent?: 'COMMENT'
  truncatedDiff?: boolean
}

export interface EnqueueResult {
  created: boolean
  duplicateReason?: 'delivery_id' | 'logical_key'
  job: ReviewJob
}

export interface QueueStats {
  total: number
  pending: number
  processing: number
  succeeded: number
  failed: number
  staleSkipped: number
  uncertain: number
  active: number
}

export interface JobStore {
  init(): Promise<void>
  enqueue(input: ReviewJobInput, nowMs?: number): Promise<EnqueueResult>
  claimNext(workerId: string, leaseMs: number, nowMs?: number): Promise<ReviewJob | null>
  heartbeat(jobId: string, workerId: string, leaseMs: number, nowMs?: number): Promise<boolean>
  reclaimExpiredLeases(nowMs?: number): Promise<ReviewJob[]>
  markPostIntent(
    jobId: string,
    workerId: string,
    details: {
      postMarker: string
      snapshotMode?: SnapshotMode
      score?: number
      issuesCount?: number
      rejectedFindingsCount?: number
      coverage?: ReviewCoverage
      truncatedDiff?: boolean
    },
    nowMs?: number
  ): Promise<boolean>
  markPostUncertain(
    jobId: string,
    workerId: string,
    details: {
      errorCode: string
      errorMessage: string
      outcome?: Extract<
        JobOutcome,
        'post_uncertain' | 'review_lookup_incomplete' | 'bot_identity_unavailable'
      >
    },
    nowMs?: number
  ): Promise<boolean>
  resolveUncertainAsSucceeded(
    jobId: string,
    details: {
      remoteReviewId: number
      outcome?: Extract<JobOutcome, 'reconciled_posted' | 'already_posted'>
      note?: string
    },
    nowMs?: number
  ): Promise<boolean>
  recordUncertainReconciliation(
    jobId: string,
    note: string,
    nowMs?: number
  ): Promise<boolean>
  markSucceeded(
    jobId: string,
    workerId: string,
    details: {
      outcome: Extract<JobOutcome, 'review_posted' | 'already_posted' | 'empty_diff'>
      remoteReviewId?: number
      snapshotMode?: SnapshotMode
      score?: number
      issuesCount?: number
      rejectedFindingsCount?: number
      coverage?: ReviewCoverage
      reviewEvent?: 'COMMENT'
      truncatedDiff?: boolean
    },
    nowMs?: number
  ): Promise<boolean>
  markStaleSkipped(
    jobId: string,
    workerId: string,
    details: {
      outcome: Extract<
        JobOutcome,
        | 'stale_head_before_analysis'
        | 'stale_head_during_retrieval'
        | 'stale_head_before_post'
        | 'pr_closed_before_analysis'
        | 'pr_closed_before_post'
        | 'analysis_unavailable'
      >
      observedHeadSha?: string
      reason: string
    },
    nowMs?: number
  ): Promise<boolean>
  scheduleRetry(
    jobId: string,
    workerId: string,
    details: {
      nextRunAt: number
      errorCode: string
      errorMessage: string
    },
    nowMs?: number
  ): Promise<boolean>
  markFailed(
    jobId: string,
    workerId: string,
    details: {
      errorCode: string
      errorMessage: string
      postStatus?: Extract<PostStatus, 'not_dispatched' | 'rejected'>
    },
    nowMs?: number
  ): Promise<boolean>
  getJob(jobId: string): Promise<ReviewJob | null>
  getByDeliveryId(deliveryId: string): Promise<ReviewJob | null>
  getByLogicalKey(logicalKey: string): Promise<ReviewJob | null>
  listUncertainJobs(): Promise<ReviewJob[]>
  listJobs(): Promise<ReviewJob[]>
  getStats(): Promise<QueueStats>
}

interface PersistedState {
  version: 1
  jobs: ReviewJob[]
  seenDeliveries: Record<string, string>
  seenLogicalKeys: Record<string, string>
}

export interface FileJobStoreOptions {
  filePath: string
  maxQueueDepth?: number
  maxStoredJobs?: number
  maxSeenDeliveries?: number
  maxSeenLogicalKeys?: number
}

function cloneJob(job: ReviewJob): ReviewJob {
  return structuredClone(job)
}

function cloneState(state: PersistedState): PersistedState {
  return structuredClone(state)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonPrunableStatus(status: JobStatus): boolean {
  return status === 'pending' || status === 'processing' || status === 'uncertain'
}

function isQueueActiveStatus(status: JobStatus): boolean {
  return status === 'pending' || status === 'processing'
}

function normalizeLoadedJob(job: ReviewJob): ReviewJob {
  const policyVersion = job.policyVersion ?? 'v1'
  const identity =
    job.logicalKey && job.logicalHash
      ? { logicalKey: job.logicalKey, logicalHash: job.logicalHash }
      : computeLogicalReviewKey({
          installationId: job.installationId,
          owner: job.owner,
          repo: job.repo,
          pullNumber: job.pullNumber,
          headSha: job.expectedHeadSha,
          baseSha: job.baseSha,
          policyVersion,
        })
  return {
    ...job,
    policyVersion,
    logicalKey: identity.logicalKey,
    logicalHash: identity.logicalHash,
    postStatus: job.postStatus ?? 'not_dispatched',
  }
}

export class FileJobStore implements JobStore {
  private readonly filePath: string
  private readonly maxQueueDepth: number
  private readonly maxStoredJobs: number
  private readonly maxSeenDeliveries: number
  private readonly maxSeenLogicalKeys: number
  private initialized = false
  private hadCommittedState = false
  private state: PersistedState = {
    version: 1,
    jobs: [],
    seenDeliveries: {},
    seenLogicalKeys: {},
  }
  private mutex: Promise<void> = Promise.resolve()

  constructor(options: FileJobStoreOptions) {
    this.filePath = options.filePath
    this.maxQueueDepth = options.maxQueueDepth ?? 100
    this.maxStoredJobs = options.maxStoredJobs ?? 500
    this.maxSeenDeliveries = options.maxSeenDeliveries ?? Math.max(this.maxStoredJobs * 2, 1000)
    this.maxSeenLogicalKeys = options.maxSeenLogicalKeys ?? Math.max(this.maxStoredJobs * 2, 1000)
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutex.then(fn, fn)
    this.mutex = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async ensureInitialized(): Promise<void> {
    if (!this.initialized) {
      await this.initInternal()
    }
  }

  private async initInternal(): Promise<void> {
    const dir = path.dirname(this.filePath)
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 })

    try {
      const raw = await fs.promises.readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedState>
      if (
        !parsed ||
        parsed.version !== 1 ||
        !Array.isArray(parsed.jobs) ||
        !isPlainRecord(parsed.seenDeliveries)
      ) {
        throw new PermanentError('Persisted job store has invalid format', {
          code: 'PERSISTENCE_ERROR',
          statusCode: 500,
        })
      }

      const seenDeliveries: Record<string, string> = {}
      for (const [key, value] of Object.entries(parsed.seenDeliveries)) {
        if (typeof value !== 'string') {
          throw new PermanentError('Persisted job store has invalid format', {
            code: 'PERSISTENCE_ERROR',
            statusCode: 500,
          })
        }
        seenDeliveries[key] = value
      }

      const jobs = parsed.jobs.map((j) => normalizeLoadedJob(cloneJob(j)))
      const seenLogicalKeys: Record<string, string> = {}
      if (parsed.seenLogicalKeys !== undefined) {
        if (!isPlainRecord(parsed.seenLogicalKeys)) {
          throw new PermanentError('Persisted job store has invalid format', {
            code: 'PERSISTENCE_ERROR',
            statusCode: 500,
          })
        }
        for (const [key, value] of Object.entries(parsed.seenLogicalKeys)) {
          if (typeof value !== 'string') {
            throw new PermanentError('Persisted job store has invalid format', {
              code: 'PERSISTENCE_ERROR',
              statusCode: 500,
            })
          }
          seenLogicalKeys[key] = value
        }
      }

      for (const job of jobs) {
        if (!seenLogicalKeys[job.logicalKey]) {
          seenLogicalKeys[job.logicalKey] = job.jobId
        }
      }

      this.state = {
        version: 1,
        jobs,
        seenDeliveries,
        seenLogicalKeys,
      }
      this.hadCommittedState = true
    } catch (err) {
      const nodeErr = err as NodeJS.ErrnoException
      if (nodeErr.code === 'ENOENT' && !this.hadCommittedState) {
        const emptyState: PersistedState = {
          version: 1,
          jobs: [],
          seenDeliveries: {},
          seenLogicalKeys: {},
        }
        await this.persistInternal(emptyState)
      } else if (err instanceof PermanentError) {
        throw err
      } else {
        throw new PermanentError('Failed to load persisted job store', {
          code: 'PERSISTENCE_ERROR',
          statusCode: 500,
          cause: err,
        })
      }
    }

    this.initialized = true
  }

  private async commitMutation<T>(mutator: (draft: PersistedState) => T): Promise<T> {
    const draft = cloneState(this.state)
    const result = mutator(draft)
    await this.persistInternal(draft)
    return result
  }

  private async persistInternal(nextState: PersistedState): Promise<void> {
    const dir = path.dirname(this.filePath)
    const tmpPath = path.join(
      dir,
      `.${path.basename(this.filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
    )

    let payload: string
    try {
      payload = JSON.stringify(nextState, null, 2)
    } catch (err) {
      throw new PermanentError('Failed to serialize job store state', {
        code: 'PERSISTENCE_ERROR',
        statusCode: 500,
        cause: err,
      })
    }

    let handle: fs.promises.FileHandle | null = null
    let renameAttempted = false
    try {
      handle = await fs.promises.open(tmpPath, 'w', 0o600)
      await handle.writeFile(payload, 'utf8')
      await handle.sync()
      await handle.close()
      handle = null

      renameAttempted = true
      await fs.promises.rename(tmpPath, this.filePath)
    } catch (err) {
      if (handle) await handle.close().catch(() => undefined)
      await fs.promises.unlink(tmpPath).catch(() => undefined)
      if (renameAttempted) {
        // Rename may or may not have durably replaced the store file.
        // Invalidate cached in-memory state so the next operation reloads from disk
        // instead of blindly rolling back or serving speculative state.
        this.initialized = false
        throw new PermanentError(
          'Ambiguous failure while replacing job store file; cached state invalidated for reload',
          {
            code: 'PERSISTENCE_ERROR',
            statusCode: 500,
            cause: err,
          }
        )
      }
      throw new PermanentError('Failed to persist job store atomically', {
        code: 'PERSISTENCE_ERROR',
        statusCode: 500,
        cause: err,
      })
    }

    this.state = nextState
    this.hadCommittedState = true

    // Best-effort directory fsync for crash durability where supported by the OS.
    let dirHandle: fs.promises.FileHandle | null = null
    try {
      dirHandle = await fs.promises.open(dir, 'r')
      await dirHandle.sync()
    } catch {
      // Some filesystems do not allow fsync on directories.
    } finally {
      if (dirHandle) await dirHandle.close().catch(() => undefined)
    }
  }

  private pruneState(state: PersistedState): void {
    if (state.jobs.length > this.maxStoredJobs) {
      const terminal = state.jobs
        .filter((j) => !isNonPrunableStatus(j.status))
        .sort((a, b) => (a.finishedAt ?? a.updatedAt) - (b.finishedAt ?? b.updatedAt))

      const toDrop = new Set<string>()
      let excess = state.jobs.length - this.maxStoredJobs
      for (const job of terminal) {
        if (excess <= 0) break
        toDrop.add(job.jobId)
        excess -= 1
      }
      if (toDrop.size > 0) {
        state.jobs = state.jobs.filter((j) => !toDrop.has(j.jobId))
      }
    }

    const deliveryKeys = Object.keys(state.seenDeliveries)
    if (deliveryKeys.length > this.maxSeenDeliveries) {
      const keptJobIds = new Set(state.jobs.map((j) => j.jobId))
      let toRemove = deliveryKeys.length - this.maxSeenDeliveries
      for (const key of deliveryKeys) {
        if (toRemove <= 0) break
        if (keptJobIds.has(state.seenDeliveries[key])) continue
        delete state.seenDeliveries[key]
        toRemove -= 1
      }
    }

    const logicalKeys = Object.keys(state.seenLogicalKeys)
    if (logicalKeys.length > this.maxSeenLogicalKeys) {
      const keptLogicalKeys = new Set(state.jobs.map((j) => j.logicalKey))
      let toRemove = logicalKeys.length - this.maxSeenLogicalKeys
      for (const key of logicalKeys) {
        if (toRemove <= 0) break
        if (keptLogicalKeys.has(key)) continue
        delete state.seenLogicalKeys[key]
        toRemove -= 1
      }
    }
  }

  async init(): Promise<void> {
    await this.withLock(async () => {
      await this.initInternal()
    })
  }

  async enqueue(input: ReviewJobInput, nowMs: number = Date.now()): Promise<EnqueueResult> {
    return this.withLock(async () => {
      await this.ensureInitialized()

      const policyVersion = input.policyVersion ?? 'v1'
      const normalizedHead = input.expectedHeadSha.toLowerCase()
      const normalizedBase = input.baseSha?.toLowerCase()
      const { logicalKey, logicalHash } = computeLogicalReviewKey({
        installationId: input.installationId,
        owner: input.owner,
        repo: input.repo,
        pullNumber: input.pullNumber,
        headSha: normalizedHead,
        baseSha: normalizedBase,
        policyVersion,
      })

      const existingByDelivery = this.state.seenDeliveries[input.deliveryId]
      if (existingByDelivery) {
        const existing = this.state.jobs.find((j) => j.jobId === existingByDelivery)
        if (existing) {
          return { created: false, duplicateReason: 'delivery_id', job: cloneJob(existing) }
        }
        return {
          created: false,
          duplicateReason: 'delivery_id',
          job: {
            ...input,
            expectedHeadSha: normalizedHead,
            baseSha: normalizedBase,
            policyVersion,
            logicalKey,
            logicalHash,
            jobId: existingByDelivery,
            status: 'succeeded',
            postStatus: 'confirmed',
            attempts: 0,
            reclaimedCount: 0,
            createdAt: nowMs,
            updatedAt: nowMs,
            nextRunAt: nowMs,
          },
        }
      }

      const existingByLogicalKey = this.state.seenLogicalKeys[logicalKey]
      if (existingByLogicalKey) {
        // Record the duplicate delivery ID against the canonical job so repeats stay deduplicated.
        await this.commitMutation((draft) => {
          draft.seenDeliveries[input.deliveryId] = existingByLogicalKey
        })

        const existing = this.state.jobs.find((j) => j.jobId === existingByLogicalKey)
        if (existing) {
          return { created: false, duplicateReason: 'logical_key', job: cloneJob(existing) }
        }
        return {
          created: false,
          duplicateReason: 'logical_key',
          job: {
            ...input,
            expectedHeadSha: normalizedHead,
            baseSha: normalizedBase,
            policyVersion,
            logicalKey,
            logicalHash,
            jobId: existingByLogicalKey,
            status: 'succeeded',
            postStatus: 'confirmed',
            attempts: 0,
            reclaimedCount: 0,
            createdAt: nowMs,
            updatedAt: nowMs,
            nextRunAt: nowMs,
          },
        }
      }

      const activeCount = this.state.jobs.filter((j) => isQueueActiveStatus(j.status)).length
      if (activeCount >= this.maxQueueDepth) {
        throw new QueueFullError(`Review queue is full (${activeCount}/${this.maxQueueDepth})`)
      }

      const job: ReviewJob = {
        ...input,
        expectedHeadSha: normalizedHead,
        baseSha: normalizedBase,
        policyVersion,
        logicalKey,
        logicalHash,
        jobId: `job_${crypto.randomUUID()}`,
        status: 'pending',
        postStatus: 'not_dispatched',
        attempts: 0,
        reclaimedCount: 0,
        createdAt: nowMs,
        updatedAt: nowMs,
        nextRunAt: nowMs,
      }

      await this.commitMutation((draft) => {
        draft.jobs.push(cloneJob(job))
        draft.seenDeliveries[input.deliveryId] = job.jobId
        draft.seenLogicalKeys[logicalKey] = job.jobId
        this.pruneState(draft)
      })

      return { created: true, job: cloneJob(job) }
    })
  }

  async claimNext(
    workerId: string,
    leaseMs: number,
    nowMs: number = Date.now()
  ): Promise<ReviewJob | null> {
    return this.withLock(async () => {
      await this.ensureInitialized()

      const eligible = this.state.jobs
        .filter(
          (j) =>
            j.status === 'pending' &&
            j.postStatus !== 'dispatching' &&
            j.postStatus !== 'uncertain' &&
            j.nextRunAt <= nowMs
        )
        .sort((a, b) => a.nextRunAt - b.nextRunAt || a.createdAt - b.createdAt)

      const targetJobId = eligible[0]?.jobId
      if (!targetJobId) return null

      return this.commitMutation((draft) => {
        const job = draft.jobs.find((j) => j.jobId === targetJobId)!
        job.status = 'processing'
        job.workerId = workerId
        job.attempts += 1
        job.startedAt = nowMs
        job.updatedAt = nowMs
        job.leaseExpiresAt = nowMs + leaseMs
        return cloneJob(job)
      })
    })
  }

  async heartbeat(
    jobId: string,
    workerId: string,
    leaseMs: number,
    nowMs: number = Date.now()
  ): Promise<boolean> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const current = this.state.jobs.find((j) => j.jobId === jobId)
      if (!current || current.status !== 'processing' || current.workerId !== workerId) {
        return false
      }
      await this.commitMutation((draft) => {
        const job = draft.jobs.find((j) => j.jobId === jobId)!
        job.leaseExpiresAt = nowMs + leaseMs
        job.updatedAt = nowMs
      })
      return true
    })
  }

  async reclaimExpiredLeases(nowMs: number = Date.now()): Promise<ReviewJob[]> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const hasExpired = this.state.jobs.some(
        (j) => j.status === 'processing' && (j.leaseExpiresAt ?? 0) <= nowMs
      )
      if (!hasExpired) {
        return []
      }

      return this.commitMutation((draft) => {
        const reclaimed: ReviewJob[] = []
        for (const job of draft.jobs) {
          if (job.status !== 'processing') continue
          if ((job.leaseExpiresAt ?? 0) > nowMs) continue

          job.workerId = undefined
          job.leaseExpiresAt = undefined
          job.updatedAt = nowMs

          if (job.postStatus === 'dispatching' || job.postStatus === 'uncertain') {
            job.status = 'uncertain'
            job.postStatus = 'uncertain'
            job.outcome = 'post_uncertain'
            job.reclaimedCount += 1
            job.lastErrorCode = 'POST_OUTCOME_UNCERTAIN'
            job.lastError =
              'Worker lease expired after review POST intent was persisted; reconciliation required before any retry'
          } else if (job.attempts < job.maxAttempts) {
            job.status = 'pending'
            job.nextRunAt = nowMs
            job.reclaimedCount += 1
            job.lastErrorCode = 'LEASE_EXPIRED'
            job.lastError = 'Worker lease expired before completion; requeued for recovery'
          } else {
            job.status = 'failed'
            job.finishedAt = nowMs
            job.lastErrorCode = 'LEASE_EXPIRED'
            job.lastError = 'Worker lease expired and max attempts were exhausted'
          }
          reclaimed.push(cloneJob(job))
        }
        return reclaimed
      })
    })
  }

  async markPostIntent(
    jobId: string,
    workerId: string,
    details: {
      postMarker: string
      snapshotMode?: SnapshotMode
      score?: number
      issuesCount?: number
      rejectedFindingsCount?: number
      coverage?: ReviewCoverage
      truncatedDiff?: boolean
    },
    nowMs: number = Date.now()
  ): Promise<boolean> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const current = this.state.jobs.find((j) => j.jobId === jobId)
      if (!current || current.status !== 'processing' || current.workerId !== workerId) {
        return false
      }
      if (
        current.postStatus === 'dispatching' ||
        current.postStatus === 'uncertain' ||
        current.postStatus === 'confirmed'
      ) {
        return false
      }

      await this.commitMutation((draft) => {
        const job = draft.jobs.find((j) => j.jobId === jobId)!
        job.postStatus = 'dispatching'
        job.postIntentAt = nowMs
        job.postMarker = details.postMarker
        job.snapshotMode = details.snapshotMode
        job.score = details.score
        job.issuesCount = details.issuesCount
        job.rejectedFindingsCount = details.rejectedFindingsCount
        job.coverage = details.coverage ? structuredClone(details.coverage) : undefined
        job.reviewEvent = 'COMMENT'
        job.truncatedDiff = details.truncatedDiff
        job.updatedAt = nowMs
      })
      return true
    })
  }

  async markPostUncertain(
    jobId: string,
    workerId: string,
    details: {
      errorCode: string
      errorMessage: string
      outcome?: Extract<
        JobOutcome,
        'post_uncertain' | 'review_lookup_incomplete' | 'bot_identity_unavailable'
      >
    },
    nowMs: number = Date.now()
  ): Promise<boolean> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const current = this.state.jobs.find((j) => j.jobId === jobId)
      if (!current || current.status !== 'processing' || current.workerId !== workerId) {
        return false
      }

      await this.commitMutation((draft) => {
        const job = draft.jobs.find((j) => j.jobId === jobId)!
        job.status = 'uncertain'
        job.postStatus = 'uncertain'
        job.outcome = details.outcome ?? 'post_uncertain'
        job.lastErrorCode = details.errorCode
        job.lastError = details.errorMessage.slice(0, 500)
        job.workerId = undefined
        job.leaseExpiresAt = undefined
        job.updatedAt = nowMs
      })
      return true
    })
  }

  async resolveUncertainAsSucceeded(
    jobId: string,
    details: {
      remoteReviewId: number
      outcome?: Extract<JobOutcome, 'reconciled_posted' | 'already_posted'>
      note?: string
    },
    nowMs: number = Date.now()
  ): Promise<boolean> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const current = this.state.jobs.find((j) => j.jobId === jobId)
      if (!current || current.status !== 'uncertain') {
        return false
      }

      await this.commitMutation((draft) => {
        const job = draft.jobs.find((j) => j.jobId === jobId)!
        job.status = 'succeeded'
        job.postStatus = 'confirmed'
        job.outcome = details.outcome ?? 'reconciled_posted'
        job.remoteReviewId = details.remoteReviewId
        job.lastReconciledAt = nowMs
        job.lastReconciliationNote = details.note?.slice(0, 500)
        job.lastError = undefined
        job.lastErrorCode = undefined
        job.finishedAt = nowMs
        job.updatedAt = nowMs
        this.pruneState(draft)
      })
      return true
    })
  }

  async recordUncertainReconciliation(
    jobId: string,
    note: string,
    nowMs: number = Date.now()
  ): Promise<boolean> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const current = this.state.jobs.find((j) => j.jobId === jobId)
      if (!current || current.status !== 'uncertain') {
        return false
      }

      await this.commitMutation((draft) => {
        const job = draft.jobs.find((j) => j.jobId === jobId)!
        job.lastReconciledAt = nowMs
        job.lastReconciliationNote = note.slice(0, 500)
        job.updatedAt = nowMs
      })
      return true
    })
  }

  async markSucceeded(
    jobId: string,
    workerId: string,
    details: {
      outcome: Extract<JobOutcome, 'review_posted' | 'already_posted' | 'empty_diff'>
      remoteReviewId?: number
      snapshotMode?: SnapshotMode
      score?: number
      issuesCount?: number
      rejectedFindingsCount?: number
      coverage?: ReviewCoverage
      reviewEvent?: 'COMMENT'
      truncatedDiff?: boolean
    },
    nowMs: number = Date.now()
  ): Promise<boolean> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const current = this.state.jobs.find((j) => j.jobId === jobId)
      if (!current || current.status !== 'processing' || current.workerId !== workerId) {
        return false
      }

      await this.commitMutation((draft) => {
        const job = draft.jobs.find((j) => j.jobId === jobId)!
        job.status = 'succeeded'
        job.outcome = details.outcome
        if (details.outcome === 'review_posted' || details.outcome === 'already_posted') {
          job.postStatus = 'confirmed'
        }
        if (details.remoteReviewId !== undefined) {
          job.remoteReviewId = details.remoteReviewId
        }
        if (details.snapshotMode !== undefined) {
          job.snapshotMode = details.snapshotMode
        }
        job.score = details.score
        job.issuesCount = details.issuesCount
        job.rejectedFindingsCount = details.rejectedFindingsCount
        if (details.coverage !== undefined) {
          job.coverage = structuredClone(details.coverage)
        }
        job.reviewEvent = details.reviewEvent
        job.truncatedDiff = details.truncatedDiff
        job.workerId = undefined
        job.leaseExpiresAt = undefined
        job.lastError = undefined
        job.lastErrorCode = undefined
        job.finishedAt = nowMs
        job.updatedAt = nowMs
        this.pruneState(draft)
      })
      return true
    })
  }

  async markStaleSkipped(
    jobId: string,
    workerId: string,
    details: {
      outcome: Extract<
        JobOutcome,
        | 'stale_head_before_analysis'
        | 'stale_head_during_retrieval'
        | 'stale_head_before_post'
        | 'pr_closed_before_analysis'
        | 'pr_closed_before_post'
        | 'analysis_unavailable'
      >
      observedHeadSha?: string
      reason: string
    },
    nowMs: number = Date.now()
  ): Promise<boolean> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const current = this.state.jobs.find((j) => j.jobId === jobId)
      if (!current || current.status !== 'processing' || current.workerId !== workerId) {
        return false
      }

      await this.commitMutation((draft) => {
        const job = draft.jobs.find((j) => j.jobId === jobId)!
        job.status = 'stale_skipped'
        job.outcome = details.outcome
        job.observedHeadSha = details.observedHeadSha
        job.lastError = details.reason.slice(0, 500)
        job.lastErrorCode = undefined
        job.workerId = undefined
        job.leaseExpiresAt = undefined
        job.finishedAt = nowMs
        job.updatedAt = nowMs
        this.pruneState(draft)
      })
      return true
    })
  }

  async scheduleRetry(
    jobId: string,
    workerId: string,
    details: {
      nextRunAt: number
      errorCode: string
      errorMessage: string
    },
    nowMs: number = Date.now()
  ): Promise<boolean> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const current = this.state.jobs.find((j) => j.jobId === jobId)
      if (!current || current.status !== 'processing' || current.workerId !== workerId) {
        return false
      }
      if (current.postStatus === 'dispatching' || current.postStatus === 'uncertain') {
        return false
      }

      await this.commitMutation((draft) => {
        const job = draft.jobs.find((j) => j.jobId === jobId)!
        job.status = 'pending'
        job.nextRunAt = details.nextRunAt
        job.lastErrorCode = details.errorCode
        job.lastError = details.errorMessage.slice(0, 500)
        job.workerId = undefined
        job.leaseExpiresAt = undefined
        job.updatedAt = nowMs
      })
      return true
    })
  }

  async markFailed(
    jobId: string,
    workerId: string,
    details: {
      errorCode: string
      errorMessage: string
      postStatus?: Extract<PostStatus, 'not_dispatched' | 'rejected'>
    },
    nowMs: number = Date.now()
  ): Promise<boolean> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const current = this.state.jobs.find((j) => j.jobId === jobId)
      if (!current || current.status !== 'processing' || current.workerId !== workerId) {
        return false
      }

      await this.commitMutation((draft) => {
        const job = draft.jobs.find((j) => j.jobId === jobId)!
        job.status = 'failed'
        if (details.postStatus) {
          job.postStatus = details.postStatus
        }
        job.lastErrorCode = details.errorCode
        job.lastError = details.errorMessage.slice(0, 500)
        job.workerId = undefined
        job.leaseExpiresAt = undefined
        job.finishedAt = nowMs
        job.updatedAt = nowMs
        this.pruneState(draft)
      })
      return true
    })
  }

  async getJob(jobId: string): Promise<ReviewJob | null> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const job = this.state.jobs.find((j) => j.jobId === jobId)
      return job ? cloneJob(job) : null
    })
  }

  async getByDeliveryId(deliveryId: string): Promise<ReviewJob | null> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const jobId = this.state.seenDeliveries[deliveryId]
      if (!jobId) return null
      const job = this.state.jobs.find((j) => j.jobId === jobId)
      return job ? cloneJob(job) : null
    })
  }

  async getByLogicalKey(logicalKey: string): Promise<ReviewJob | null> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      const jobId = this.state.seenLogicalKeys[logicalKey]
      if (!jobId) return null
      const job = this.state.jobs.find((j) => j.jobId === jobId)
      return job ? cloneJob(job) : null
    })
  }

  async listUncertainJobs(): Promise<ReviewJob[]> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      return this.state.jobs.filter((j) => j.status === 'uncertain').map((j) => cloneJob(j))
    })
  }

  async listJobs(): Promise<ReviewJob[]> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      return this.state.jobs.map((j) => cloneJob(j))
    })
  }

  async getStats(): Promise<QueueStats> {
    return this.withLock(async () => {
      await this.ensureInitialized()
      let pending = 0
      let processing = 0
      let succeeded = 0
      let failed = 0
      let staleSkipped = 0
      let uncertain = 0
      for (const job of this.state.jobs) {
        if (job.status === 'pending') pending += 1
        else if (job.status === 'processing') processing += 1
        else if (job.status === 'succeeded') succeeded += 1
        else if (job.status === 'failed') failed += 1
        else if (job.status === 'stale_skipped') staleSkipped += 1
        else if (job.status === 'uncertain') uncertain += 1
      }
      return {
        total: this.state.jobs.length,
        pending,
        processing,
        succeeded,
        failed,
        staleSkipped,
        uncertain,
        active: pending + processing,
      }
    })
  }
}
