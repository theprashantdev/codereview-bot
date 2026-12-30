import type { Octokit } from '@octokit/rest'
import { classifyProviderError, PermanentError } from '../errors'
import type { DiffFile } from './diff'
import { getInstallationOctokit } from './app'

export interface PullRequestTarget {
  installationId: number
  owner: string
  repo: string
  pullNumber: number
}

export interface PullRequestMetadata {
  number: number
  state: string
  headSha: string
  baseSha?: string
  draft: boolean
}

export interface ExistingReview {
  id: number
  body: string
  commitId: string | null
  userLogin: string | null
}

export interface ListReviewsResult {
  reviews: ExistingReview[]
  pagesFetched: number
  complete: boolean
}

export interface ListFilesOptions {
  expectedHeadSha?: string
  expectedBaseSha?: string
}

export interface ListFilesResult {
  files: DiffFile[]
  pagesFetched: number
  truncated: boolean
  revisionConsistent?: boolean
  observedHeadSha?: string
}

export interface CompareRevisionsResult {
  files: DiffFile[]
  baseSha: string
  headSha: string
  totalCommits: number
  snapshotVerified: boolean
  truncated: boolean
  missingPatchFiles: string[]
}

export interface CreateReviewInput {
  commitId: string
  body: string
  event: 'COMMENT'
}

export interface GitHubProvider {
  getPullRequest(target: PullRequestTarget, signal?: AbortSignal): Promise<PullRequestMetadata>
  listPullRequestFiles(
    target: PullRequestTarget,
    signal?: AbortSignal,
    options?: ListFilesOptions
  ): Promise<ListFilesResult>
  compareRevisions?(
    target: PullRequestTarget,
    baseSha: string,
    headSha: string,
    signal?: AbortSignal
  ): Promise<CompareRevisionsResult>
  listPullRequestReviews(target: PullRequestTarget, signal?: AbortSignal): Promise<ListReviewsResult>
  createPullRequestReview(
    target: PullRequestTarget,
    review: CreateReviewInput,
    signal?: AbortSignal
  ): Promise<{ id?: number }>
}

export interface OctokitProviderOptions {
  getOctokit?: (installationId: number) => Promise<Octokit>
  maxDiffPages?: number
  maxDiffFiles?: number
  maxReviewPages?: number
  timeoutMs?: number
}

const GITHUB_COMPARE_FILE_LIMIT = 300

export class OctokitGitHubProvider implements GitHubProvider {
  private readonly getOctokit: (installationId: number) => Promise<Octokit>
  private readonly maxDiffPages: number
  private readonly maxDiffFiles: number
  private readonly maxReviewPages: number
  private readonly timeoutMs: number

  constructor(options: OctokitProviderOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 15_000
    this.maxDiffPages = options.maxDiffPages ?? 5
    this.maxDiffFiles = options.maxDiffFiles ?? 500
    this.maxReviewPages = options.maxReviewPages ?? 3
    this.getOctokit =
      options.getOctokit ??
      ((installationId) => getInstallationOctokit(installationId, { timeoutMs: this.timeoutMs }))
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (err) {
      throw classifyProviderError(err, 'github')
    }
  }

  private requestOpts(signal?: AbortSignal): { timeout: number; signal?: AbortSignal } {
    return signal ? { timeout: this.timeoutMs, signal } : { timeout: this.timeoutMs }
  }

  async getPullRequest(target: PullRequestTarget, signal?: AbortSignal): Promise<PullRequestMetadata> {
    return this.run(async () => {
      const octokit = await this.getOctokit(target.installationId)
      const res = await octokit.rest.pulls.get({
        owner: target.owner,
        repo: target.repo,
        pull_number: target.pullNumber,
        request: this.requestOpts(signal),
      })
      return {
        number: res.data.number,
        state: res.data.state,
        headSha: res.data.head.sha.toLowerCase(),
        baseSha: res.data.base?.sha ? res.data.base.sha.toLowerCase() : undefined,
        draft: Boolean(res.data.draft),
      }
    })
  }

  async compareRevisions(
    target: PullRequestTarget,
    baseSha: string,
    headSha: string,
    signal?: AbortSignal
  ): Promise<CompareRevisionsResult> {
    const normalizedBase = baseSha.toLowerCase()
    const normalizedHead = headSha.toLowerCase()

    try {
      const octokit = await this.getOctokit(target.installationId)
      const res = await octokit.rest.repos.compareCommitsWithBasehead({
        owner: target.owner,
        repo: target.repo,
        basehead: `${normalizedBase}...${normalizedHead}`,
        request: this.requestOpts(signal),
      })

      const data = res.data
      const returnedBase = data.base_commit?.sha?.toLowerCase()
      const baseMatches = !returnedBase || returnedBase === normalizedBase

      const totalCommits = typeof data.total_commits === 'number' ? data.total_commits : 0
      const commits = Array.isArray(data.commits) ? data.commits : []
      const headMatches =
        totalCommits === 0 ||
        commits.length < totalCommits ||
        commits[commits.length - 1]?.sha?.toLowerCase() === normalizedHead

      const rawFiles = Array.isArray(data.files) ? data.files : []
      const truncated = rawFiles.length >= GITHUB_COMPARE_FILE_LIMIT
      const files: DiffFile[] = []
      const missingPatchFiles: string[] = []

      for (const f of rawFiles) {
        if (files.length >= this.maxDiffFiles) {
          break
        }
        if (f.status !== 'removed' && !f.patch) {
          missingPatchFiles.push(f.filename)
        }
        files.push({
          filename: f.filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          patch: f.patch,
        })
      }

      const cappedByMaxDiffFiles = rawFiles.length > this.maxDiffFiles
      const snapshotVerified = baseMatches && headMatches && !truncated && !cappedByMaxDiffFiles

      return {
        files,
        baseSha: returnedBase ?? normalizedBase,
        headSha: normalizedHead,
        totalCommits,
        snapshotVerified,
        truncated: truncated || cappedByMaxDiffFiles,
        missingPatchFiles,
      }
    } catch (err) {
      const classified = classifyProviderError(err, 'github')
      if (classified.code === 'NOT_FOUND' || classified.code === 'UNPROCESSABLE') {
        throw new PermanentError(
          `Revision comparison unavailable for ${normalizedBase.slice(0, 7)}...${normalizedHead.slice(0, 7)}`,
          {
            code: 'REVISION_UNAVAILABLE',
            statusCode: classified.statusCode,
            cause: err,
          }
        )
      }
      throw classified
    }
  }

  async listPullRequestFiles(
    target: PullRequestTarget,
    signal?: AbortSignal,
    options: ListFilesOptions = {}
  ): Promise<ListFilesResult> {
    return this.run(async () => {
      const octokit = await this.getOctokit(target.installationId)
      const perPage = 100
      const files: DiffFile[] = []
      let pagesFetched = 0
      let truncated = false
      const expectedHead = options.expectedHeadSha?.toLowerCase()
      const expectedBase = options.expectedBaseSha?.toLowerCase()

      const verifyRevision = async (): Promise<{ ok: boolean; observedHeadSha?: string }> => {
        if (!expectedHead && !expectedBase) return { ok: true }
        const prRes = await octokit.rest.pulls.get({
          owner: target.owner,
          repo: target.repo,
          pull_number: target.pullNumber,
          request: this.requestOpts(signal),
        })
        const currentHead = prRes.data.head.sha.toLowerCase()
        const currentBase = prRes.data.base?.sha?.toLowerCase()
        if (expectedHead && currentHead !== expectedHead) {
          return { ok: false, observedHeadSha: currentHead }
        }
        if (expectedBase && currentBase && currentBase !== expectedBase) {
          return { ok: false, observedHeadSha: currentHead }
        }
        return { ok: true, observedHeadSha: currentHead }
      }

      if (expectedHead || expectedBase) {
        const before = await verifyRevision()
        if (!before.ok) {
          return {
            files: [],
            pagesFetched: 0,
            truncated: true,
            revisionConsistent: false,
            observedHeadSha: before.observedHeadSha,
          }
        }
      }

      for (let page = 1; page <= this.maxDiffPages; page += 1) {
        if (signal?.aborted) {
          throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
        }

        const res = await octokit.rest.pulls.listFiles({
          owner: target.owner,
          repo: target.repo,
          pull_number: target.pullNumber,
          per_page: perPage,
          page,
          request: this.requestOpts(signal),
        })
        pagesFetched += 1

        for (const f of res.data) {
          if (files.length >= this.maxDiffFiles) {
            truncated = true
            break
          }
          files.push({
            filename: f.filename,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            patch: f.patch,
          })
        }

        if (expectedHead || expectedBase) {
          const check = await verifyRevision()
          if (!check.ok) {
            return {
              files: [],
              pagesFetched,
              truncated: true,
              revisionConsistent: false,
              observedHeadSha: check.observedHeadSha,
            }
          }
        }

        if (truncated) break
        if (res.data.length < perPage) break
        if (page === this.maxDiffPages) {
          truncated = true
        }
      }

      return {
        files,
        pagesFetched,
        truncated,
        revisionConsistent: true,
        observedHeadSha: expectedHead,
      }
    })
  }

  async listPullRequestReviews(
    target: PullRequestTarget,
    signal?: AbortSignal
  ): Promise<ListReviewsResult> {
    return this.run(async () => {
      const octokit = await this.getOctokit(target.installationId)
      const perPage = 100
      const reviews: ExistingReview[] = []
      let pagesFetched = 0
      let complete = false

      for (let page = 1; page <= this.maxReviewPages; page += 1) {
        if (signal?.aborted) {
          throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
        }

        const res = await octokit.rest.pulls.listReviews({
          owner: target.owner,
          repo: target.repo,
          pull_number: target.pullNumber,
          per_page: perPage,
          page,
          request: this.requestOpts(signal),
        })
        pagesFetched += 1

        for (const r of res.data) {
          reviews.push({
            id: r.id,
            body: r.body ?? '',
            commitId: r.commit_id ? r.commit_id.toLowerCase() : null,
            userLogin: r.user?.login ?? null,
          })
        }

        if (res.data.length < perPage) {
          complete = true
          break
        }
      }

      return { reviews, pagesFetched, complete }
    })
  }

  async createPullRequestReview(
    target: PullRequestTarget,
    review: CreateReviewInput,
    signal?: AbortSignal
  ): Promise<{ id?: number }> {
    if ((review.event as string) !== 'COMMENT') {
      throw new PermanentError(
        `Disallowed review event "${String(review.event)}"; only advisory COMMENT reviews are permitted`,
        {
          code: 'BAD_REQUEST',
          statusCode: 400,
        }
      )
    }

    return this.run(async () => {
      const octokit = await this.getOctokit(target.installationId)
      const res = await octokit.rest.pulls.createReview({
        owner: target.owner,
        repo: target.repo,
        pull_number: target.pullNumber,
        commit_id: review.commitId,
        body: review.body,
        event: 'COMMENT',
        request: this.requestOpts(signal),
      })
      return { id: res.data?.id }
    })
  }
}
