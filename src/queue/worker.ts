import crypto from 'crypto'
import type { AnalysisProvider } from '../ai/analyze'
import type { AppLimits } from '../config'
import { AppError, computeBackoffMs } from '../errors'
import type { GitHubProvider } from '../github/client'
import type { Logger } from '../utils/logger'
import { processReviewJob, reconcileUncertainJob } from './processor'
import type { JobStore, ReviewJob } from './store'

export interface ReviewWorkerOptions {
  store: JobStore
  github: GitHubProvider
  analyzer: AnalysisProvider
  limits: AppLimits
  logger: Logger
  botLogin?: string
  workerId?: string
  now?: () => number
  random?: () => number
}

export class ReviewWorker {
  readonly workerId: string
  private readonly store: JobStore
  private readonly github: GitHubProvider
  private readonly analyzer: AnalysisProvider
  private readonly limits: AppLimits
  private readonly logger: Logger
  private readonly botLogin?: string
  private readonly now: () => number
  private readonly random: () => number

  private running = false
  private stopping = false
  private pollTimer: NodeJS.Timeout | null = null
  private activeJobPromise: Promise<void> | null = null
  private wakeRequested = false

  constructor(options: ReviewWorkerOptions) {
    this.workerId = options.workerId ?? `worker_${process.pid}_${crypto.randomBytes(4).toString('hex')}`
    this.store = options.store
    this.github = options.github
    this.analyzer = options.analyzer
    this.limits = options.limits
    this.logger = options.logger
    this.botLogin = options.botLogin
    this.now = options.now ?? (() => Date.now())
    this.random = options.random ?? (() => Math.random())
  }

  async start(): Promise<void> {
    if (this.running) return
    this.running = true
    this.stopping = false
    await this.store.init()
    const reclaimed = await this.store.reclaimExpiredLeases(this.now())
    if (reclaimed.length > 0) {
      this.logger.warn('Reclaimed expired job leases on startup', {
        workerId: this.workerId,
        count: reclaimed.length,
        jobIds: reclaimed.map((j) => j.jobId),
        uncertainCount: reclaimed.filter((j) => j.status === 'uncertain').length,
      })
    }
    this.schedulePoll(0)
  }

  wake(): void {
    if (!this.running || this.stopping) return
    if (this.activeJobPromise) {
      this.wakeRequested = true
      return
    }
    this.schedulePoll(0)
  }

  async stop(timeoutMs: number = this.limits.shutdownTimeoutMs): Promise<void> {
    this.stopping = true
    this.running = false
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    if (!this.activeJobPromise) return

    let timer: NodeJS.Timeout | undefined
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
      timer.unref?.()
    })

    const result = await Promise.race([
      this.activeJobPromise.then(() => 'done' as const),
      timeoutPromise,
    ])
    if (timer) clearTimeout(timer)

    if (result === 'timeout') {
      this.logger.warn('Worker stop timed out with active job in flight; lease will recover it', {
        workerId: this.workerId,
        timeoutMs,
      })
    }
  }

  private schedulePoll(delayMs: number): void {
    if (!this.running || this.stopping) return
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      this.tick().catch((err) => {
        this.logger.error('Worker tick failed unexpectedly', {
          workerId: this.workerId,
          error: err,
        })
        this.schedulePoll(this.limits.pollIntervalMs)
      })
    }, delayMs)
    this.pollTimer.unref?.()
  }

  private async tick(): Promise<void> {
    if (!this.running || this.stopping || this.activeJobPromise) return

    const processed = await this.processOnce()
    if (!this.running || this.stopping) return

    if (processed || this.wakeRequested) {
      this.wakeRequested = false
      this.schedulePoll(0)
    } else {
      this.schedulePoll(this.limits.pollIntervalMs)
    }
  }

  async processOnce(): Promise<boolean> {
    const nowMs = this.now()
    const reclaimed = await this.store.reclaimExpiredLeases(nowMs)
    if (reclaimed.length > 0) {
      this.logger.warn('Reclaimed expired job leases', {
        workerId: this.workerId,
        count: reclaimed.length,
        uncertainCount: reclaimed.filter((j) => j.status === 'uncertain').length,
      })
    }

    const job = await this.store.claimNext(this.workerId, this.limits.jobLeaseMs, nowMs)
    if (!job) return false

    const execution = this.executeJob(job)
    this.activeJobPromise = execution
    try {
      await execution
    } finally {
      this.activeJobPromise = null
    }

    return true
  }

  async reconcileUncertain(jobId?: string): Promise<{ resolved: number; stillUncertain: number }> {
    const targets = jobId
      ? [await this.store.getJob(jobId)].filter((j): j is ReviewJob => j !== null && j.status === 'uncertain')
      : await this.store.listUncertainJobs()

    let resolved = 0
    let stillUncertain = 0

    for (const job of targets) {
      const abortController = new AbortController()
      const timer = setTimeout(() => {
        abortController.abort(new Error(`Reconciliation timed out after ${this.limits.githubTimeoutMs}ms`))
      }, this.limits.githubTimeoutMs)
      timer.unref?.()

      try {
        const result = await reconcileUncertainJob(
          job,
          { github: this.github, botLogin: this.botLogin },
          abortController.signal
        )
        if (result.kind === 'found') {
          const ok = await this.store.resolveUncertainAsSucceeded(
            job.jobId,
            {
              remoteReviewId: result.remoteReviewId,
              outcome: 'reconciled_posted',
              note: result.note,
            },
            this.now()
          )
          if (ok) resolved += 1
          this.logger.info('Reconciled uncertain review job against existing remote review', {
            workerId: this.workerId,
            jobId: job.jobId,
            remoteReviewId: result.remoteReviewId,
          })
        } else {
          await this.store.recordUncertainReconciliation(job.jobId, result.note, this.now())
          stillUncertain += 1
          this.logger.warn('Uncertain review job could not be resolved; manual resolution required', {
            workerId: this.workerId,
            jobId: job.jobId,
            completeLookup: result.complete,
          })
        }
      } catch (err) {
        const note = err instanceof Error ? `Reconciliation error: ${err.message}` : 'Reconciliation failed'
        await this.store.recordUncertainReconciliation(job.jobId, note, this.now())
        stillUncertain += 1
        this.logger.warn('Failed to reconcile uncertain review job', {
          workerId: this.workerId,
          jobId: job.jobId,
          error: err,
        })
      } finally {
        clearTimeout(timer)
      }
    }

    return { resolved, stillUncertain }
  }

  private async executeJob(job: ReviewJob): Promise<void> {
    const abortController = new AbortController()
    const jobTimeout = setTimeout(() => {
      abortController.abort(new Error(`Job timed out after ${this.limits.jobTimeoutMs}ms`))
    }, this.limits.jobTimeoutMs)
    jobTimeout.unref?.()

    const heartbeatIntervalMs = Math.max(50, Math.floor(this.limits.jobLeaseMs / 3))
    const heartbeatTimer = setInterval(() => {
      void this.store
        .heartbeat(job.jobId, this.workerId, this.limits.jobLeaseMs, this.now())
        .catch(() => undefined)
    }, heartbeatIntervalMs)
    heartbeatTimer.unref?.()

    this.logger.info('Processing review job', {
      workerId: this.workerId,
      jobId: job.jobId,
      deliveryId: job.deliveryId,
      logicalHash: job.logicalHash,
      repo: `${job.owner}/${job.repo}`,
      pullNumber: job.pullNumber,
      headSha: job.expectedHeadSha.slice(0, 7),
      attempt: job.attempts,
      maxAttempts: job.maxAttempts,
    })

    try {
      const result = await processReviewJob(
        job,
        {
          github: this.github,
          analyzer: this.analyzer,
          limits: this.limits,
          botLogin: this.botLogin,
          onBeforePost: (details) =>
            this.store.markPostIntent(job.jobId, this.workerId, details, this.now()),
        },
        abortController.signal
      )

      if (result.kind === 'lease_lost') {
        this.logger.warn('Worker lost lease before review POST dispatch; aborted write', {
          workerId: this.workerId,
          jobId: job.jobId,
        })
        return
      }

      if (result.kind === 'succeeded') {
        await this.store.markSucceeded(
          job.jobId,
          this.workerId,
          {
            outcome: result.outcome,
            remoteReviewId: result.remoteReviewId,
            snapshotMode: result.snapshotMode,
            score: result.score,
            issuesCount: result.issuesCount,
            rejectedFindingsCount: result.rejectedFindingsCount,
            coverage: result.coverage,
            reviewEvent: result.reviewEvent,
            truncatedDiff: result.truncatedDiff,
          },
          this.now()
        )
        this.logger.info('Review job succeeded', {
          workerId: this.workerId,
          jobId: job.jobId,
          outcome: result.outcome,
          remoteReviewId: result.remoteReviewId,
          snapshotMode: result.snapshotMode,
          score: result.score,
          issuesCount: result.issuesCount,
          reviewEvent: result.reviewEvent,
        })
      } else if (result.kind === 'stale_skipped') {
        await this.store.markStaleSkipped(
          job.jobId,
          this.workerId,
          {
            outcome: result.outcome,
            observedHeadSha: result.observedHeadSha,
            reason: result.reason,
          },
          this.now()
        )
        this.logger.info('Review job skipped due to pull request revision state', {
          workerId: this.workerId,
          jobId: job.jobId,
          outcome: result.outcome,
          expectedHeadSha: job.expectedHeadSha.slice(0, 7),
          observedHeadSha: result.observedHeadSha?.slice(0, 7),
        })
      } else if (result.kind === 'uncertain') {
        await this.store.markPostUncertain(
          job.jobId,
          this.workerId,
          {
            errorCode: result.errorCode,
            errorMessage: result.errorMessage,
            outcome: result.outcome,
          },
          this.now()
        )
        this.logger.warn('Review job entered uncertain state; reconciliation required', {
          workerId: this.workerId,
          jobId: job.jobId,
          outcome: result.outcome,
          errorCode: result.errorCode,
        })
      } else if (result.kind === 'post_rejected') {
        await this.store.markFailed(
          job.jobId,
          this.workerId,
          {
            errorCode: result.errorCode,
            errorMessage: result.errorMessage,
            postStatus: 'rejected',
          },
          this.now()
        )
        this.logger.error('Review POST was definitively rejected by GitHub', {
          workerId: this.workerId,
          jobId: job.jobId,
          errorCode: result.errorCode,
        })
      }
    } catch (err) {
      await this.handleJobError(job, err)
    } finally {
      clearTimeout(jobTimeout)
      clearInterval(heartbeatTimer)
    }
  }

  private async handleJobError(job: ReviewJob, err: unknown): Promise<void> {
    const current = await this.store.getJob(job.jobId)
    if (current && (current.postStatus === 'dispatching' || current.postStatus === 'uncertain')) {
      const errorCode = err instanceof AppError ? err.code : 'POST_OUTCOME_UNCERTAIN'
      const errorMessage = err instanceof Error ? err.message : 'Uncertain post failure'
      await this.store.markPostUncertain(
        job.jobId,
        this.workerId,
        { errorCode, errorMessage, outcome: 'post_uncertain' },
        this.now()
      )
      return
    }

    const isAppError = err instanceof AppError
    const retryable = isAppError ? err.retryable : false
    const errorCode = isAppError ? err.code : 'INTERNAL_ERROR'
    const errorMessage = err instanceof Error ? err.message : 'Unexpected job failure'
    const retryAfterMs = isAppError ? err.retryAfterMs : undefined
    const nowMs = this.now()

    if (retryable && job.attempts < job.maxAttempts) {
      const delayMs = computeBackoffMs(job.attempts, {
        baseBackoffMs: this.limits.baseBackoffMs,
        maxBackoffMs: this.limits.maxBackoffMs,
        maxRetryAfterMs: this.limits.maxRetryAfterMs,
        retryAfterMs,
        random: this.random,
      })

      await this.store.scheduleRetry(
        job.jobId,
        this.workerId,
        {
          nextRunAt: nowMs + delayMs,
          errorCode,
          errorMessage,
        },
        nowMs
      )

      this.logger.warn('Review job failed with transient error; scheduled retry', {
        workerId: this.workerId,
        jobId: job.jobId,
        attempt: job.attempts,
        maxAttempts: job.maxAttempts,
        errorCode,
        delayMs,
      })
      return
    }

    await this.store.markFailed(
      job.jobId,
      this.workerId,
      {
        errorCode,
        errorMessage,
      },
      nowMs
    )

    this.logger.error('Review job failed permanently', {
      workerId: this.workerId,
      jobId: job.jobId,
      attempt: job.attempts,
      maxAttempts: job.maxAttempts,
      errorCode,
      retryable,
    })
  }
}
