import type { AnalysisProvider } from '../ai/analyze'
import type { AppLimits } from '../config'
import { AppError, isDefinitiveNonWriteError } from '../errors'
import type { GitHubProvider } from '../github/client'
import { buildBoundedDiff } from '../github/diff'
import {
  buildCoverageReport,
  buildDiffIndex,
  type ReviewCoverage,
  validateAndLinkFindings,
} from '../github/evidence'
import {
  buildReviewBody,
  formatReviewMarker,
  matchesExistingBotReview,
  selectReviewEvent,
} from '../github/reviewer'
import type { ReviewJob, SnapshotMode } from './store'

export type ProcessResult =
  | {
      kind: 'succeeded'
      outcome: 'review_posted' | 'already_posted' | 'empty_diff'
      remoteReviewId?: number
      snapshotMode?: SnapshotMode
      score?: number
      issuesCount?: number
      rejectedFindingsCount?: number
      coverage?: ReviewCoverage
      reviewEvent?: 'COMMENT'
      truncatedDiff?: boolean
    }
  | {
      kind: 'stale_skipped'
      outcome:
        | 'stale_head_before_analysis'
        | 'stale_head_during_retrieval'
        | 'stale_head_before_post'
        | 'pr_closed_before_analysis'
        | 'pr_closed_before_post'
        | 'analysis_unavailable'
      observedHeadSha?: string
      reason: string
    }
  | {
      kind: 'uncertain'
      outcome: 'post_uncertain' | 'review_lookup_incomplete' | 'bot_identity_unavailable'
      errorCode: string
      errorMessage: string
    }
  | {
      kind: 'post_rejected'
      errorCode: string
      errorMessage: string
    }
  | {
      kind: 'lease_lost'
    }

export interface BeforePostDetails {
  postMarker: string
  snapshotMode: SnapshotMode
  score: number
  issuesCount: number
  rejectedFindingsCount: number
  coverage: ReviewCoverage
  truncatedDiff: boolean
}

export interface ProcessorDeps {
  github: GitHubProvider
  analyzer: AnalysisProvider
  limits: Pick<AppLimits, 'maxDiffChars' | 'maxIncludedFiles' | 'maxFilePatchChars'>
  botLogin?: string
  onBeforePost?: (details: BeforePostDetails) => Promise<boolean>
}

export type ReconcileResult =
  | {
      kind: 'found'
      remoteReviewId: number
      note: string
    }
  | {
      kind: 'still_uncertain'
      complete: boolean
      note: string
    }

export async function reconcileUncertainJob(
  job: ReviewJob,
  deps: Pick<ProcessorDeps, 'github' | 'botLogin'>,
  signal?: AbortSignal
): Promise<ReconcileResult> {
  const botLogin = deps.botLogin?.trim()
  if (!botLogin) {
    return {
      kind: 'still_uncertain',
      complete: false,
      note: 'Trusted bot identity (BOT_LOGIN) is not configured; cannot confirm authorship from marker and commit SHA alone — manual resolution required.',
    }
  }

  const target = {
    installationId: job.installationId,
    owner: job.owner,
    repo: job.repo,
    pullNumber: job.pullNumber,
  }
  const expectedSha = job.expectedHeadSha.toLowerCase()
  const lookup = await deps.github.listPullRequestReviews(target, signal)

  const match = lookup.reviews.find((review) =>
    matchesExistingBotReview(review, {
      commitSha: expectedSha,
      logicalHash: job.logicalHash,
      botLogin,
    })
  )

  if (match) {
    return {
      kind: 'found',
      remoteReviewId: match.id,
      note: `Matched existing review #${match.id} by trusted bot ${botLogin}, logical marker, and revision ${expectedSha.slice(0, 7)}.`,
    }
  }

  return {
    kind: 'still_uncertain',
    complete: lookup.complete,
    note: lookup.complete
      ? `Complete lookup across ${lookup.pagesFetched} page(s) found no matching review authored by ${botLogin}; negative lookup does not prove POST failure — manual resolution required.`
      : `Incomplete lookup after ${lookup.pagesFetched} page(s); cannot determine whether remote review was created — manual resolution required.`,
  }
}

export async function processReviewJob(
  job: ReviewJob,
  deps: ProcessorDeps,
  signal?: AbortSignal
): Promise<ProcessResult> {
  const target = {
    installationId: job.installationId,
    owner: job.owner,
    repo: job.repo,
    pullNumber: job.pullNumber,
  }
  const expectedSha = job.expectedHeadSha.toLowerCase()

  // Never blindly run a job whose prior POST intent is dispatching or uncertain.
  if (job.postStatus === 'dispatching' || job.postStatus === 'uncertain') {
    return {
      kind: 'uncertain',
      outcome: 'post_uncertain',
      errorCode: 'POST_OUTCOME_UNCERTAIN',
      errorMessage: 'Job has an unresolved review POST intent; reconciliation required',
    }
  }

  const botLogin = deps.botLogin?.trim()
  if (!botLogin) {
    return {
      kind: 'uncertain',
      outcome: 'bot_identity_unavailable',
      errorCode: 'BOT_IDENTITY_UNAVAILABLE',
      errorMessage:
        'Trusted bot identity (BOT_LOGIN) is required before verifying or publishing reviews',
    }
  }

  // 1. Pre-analysis freshness check: avoid wasting LLM quota on closed or outdated PRs.
  const initialPr = await deps.github.getPullRequest(target, signal)
  if (initialPr.state.toLowerCase() !== 'open') {
    return {
      kind: 'stale_skipped',
      outcome: 'pr_closed_before_analysis',
      observedHeadSha: initialPr.headSha,
      reason: `Pull request state is "${initialPr.state}" before analysis`,
    }
  }
  if (initialPr.headSha.toLowerCase() !== expectedSha) {
    return {
      kind: 'stale_skipped',
      outcome: 'stale_head_before_analysis',
      observedHeadSha: initialPr.headSha,
      reason: `PR head changed before analysis (expected ${expectedSha.slice(0, 7)}, got ${initialPr.headSha.slice(0, 7)})`,
    }
  }

  // 2. Check existing PR reviews using trusted bot identity + logical marker + exact revision.
  const existingLookup = await deps.github.listPullRequestReviews(target, signal)
  const matchingReview = existingLookup.reviews.find((review) =>
    matchesExistingBotReview(review, {
      commitSha: expectedSha,
      logicalHash: job.logicalHash,
      botLogin,
    })
  )
  if (matchingReview) {
    return {
      kind: 'succeeded',
      outcome: 'already_posted',
      remoteReviewId: matchingReview.id,
    }
  }
  if (!existingLookup.complete) {
    return {
      kind: 'uncertain',
      outcome: 'review_lookup_incomplete',
      errorCode: 'REVIEW_LOOKUP_INCOMPLETE',
      errorMessage: `Review pagination stopped after ${existingLookup.pagesFetched} page(s); cannot rule out an existing review for ${expectedSha.slice(0, 7)}`,
    }
  }

  // 3. Revision-consistent diff retrieval.
  const baseSha = job.baseSha ?? initialPr.baseSha
  let files: Array<{
    filename: string
    status: string
    additions: number
    deletions: number
    patch?: string
  }>
  let filesTruncated = false
  let snapshotMode: SnapshotMode

  if (deps.github.compareRevisions && baseSha) {
    const compared = await deps.github.compareRevisions(target, baseSha, expectedSha, signal)
    if (!compared.snapshotVerified) {
      return {
        kind: 'stale_skipped',
        outcome: 'analysis_unavailable',
        observedHeadSha: compared.headSha,
        reason: compared.truncated
          ? 'Revision comparison hit GitHub file limit; complete revision-consistent coverage is unavailable'
          : `Revision comparison could not verify immutable snapshot for ${baseSha.slice(0, 7)}...${expectedSha.slice(0, 7)}`,
      }
    }
    files = compared.files
    filesTruncated = compared.truncated
    snapshotMode = 'immutable_compare'
  } else {
    const filesResult = await deps.github.listPullRequestFiles(target, signal, {
      expectedHeadSha: expectedSha,
      expectedBaseSha: baseSha,
    })
    if (filesResult.revisionConsistent === false) {
      return {
        kind: 'stale_skipped',
        outcome: 'stale_head_during_retrieval',
        observedHeadSha: filesResult.observedHeadSha,
        reason: `PR revision changed during multi-page file retrieval (expected ${expectedSha.slice(0, 7)}, got ${filesResult.observedHeadSha?.slice(0, 7) ?? 'unknown'})`,
      }
    }
    files = filesResult.files
    filesTruncated = filesResult.truncated
    snapshotMode = 'mutable_files_checked'
  }

  const bounded = buildBoundedDiff(files, {
    maxChars: deps.limits.maxDiffChars,
    maxIncludedFiles: deps.limits.maxIncludedFiles,
    maxFilePatchChars: deps.limits.maxFilePatchChars,
  })

  if (!bounded.diff.trim()) {
    const emptyCoverage = buildCoverageReport({
      snapshotMode,
      totalFilesDiscovered: files.length,
      filesIncluded: [],
      filesExcluded: bounded.skippedFiles,
      missingPatchFiles: bounded.missingPatchFiles,
      binaryFiles: bounded.binaryFiles,
      truncatedFiles: bounded.truncatedFiles,
      rejectedFindingsCount: 0,
      rejectedFindingsReasons: {},
      incompleteReasons: filesTruncated ? ['github_file_list_truncated'] : [],
    })
    return {
      kind: 'succeeded',
      outcome: 'empty_diff',
      snapshotMode,
      coverage: emptyCoverage,
    }
  }

  // Build deterministic evidence index strictly from the diff content sent to the LLM.
  const diffIndex = buildDiffIndex(bounded.entries)

  // 4. LLM analysis (strictly validated inside analyzer).
  const analysis = await deps.analyzer.analyze(bounded.diff, { signal })

  // 5. Validate and link every finding against the analyzed revision & diff hunks.
  const validated = validateAndLinkFindings(analysis.issues, diffIndex, {
    owner: job.owner,
    repo: job.repo,
    commitSha: expectedSha,
  })

  const incompleteReasons: string[] = []
  if (filesTruncated) incompleteReasons.push('github_file_list_truncated')
  if (snapshotMode !== 'immutable_compare') incompleteReasons.push('mutable_file_listing')

  const coverage = buildCoverageReport({
    snapshotMode,
    totalFilesDiscovered: files.length,
    filesIncluded: bounded.includedFiles,
    filesExcluded: bounded.skippedFiles,
    missingPatchFiles: bounded.missingPatchFiles,
    binaryFiles: bounded.binaryFiles,
    truncatedFiles: bounded.truncatedFiles,
    rejectedFindingsCount: validated.rejected.length,
    rejectedFindingsReasons: validated.rejectedReasons,
    incompleteReasons,
  })

  const truncatedDiff = coverage.status === 'partial'

  // 6. Post-analysis freshness check: never post a stale review if PR changed during analysis.
  const latestPr = await deps.github.getPullRequest(target, signal)
  if (latestPr.state.toLowerCase() !== 'open') {
    return {
      kind: 'stale_skipped',
      outcome: 'pr_closed_before_post',
      observedHeadSha: latestPr.headSha,
      reason: `Pull request state became "${latestPr.state}" before posting review`,
    }
  }
  if (latestPr.headSha.toLowerCase() !== expectedSha) {
    return {
      kind: 'stale_skipped',
      outcome: 'stale_head_before_post',
      observedHeadSha: latestPr.headSha,
      reason: `PR head changed before posting review (expected ${expectedSha.slice(0, 7)}, got ${latestPr.headSha.slice(0, 7)})`,
    }
  }

  // 7. Persist durable POST intent BEFORE dispatching the external write.
  const event: 'COMMENT' = selectReviewEvent(validated.accepted)
  const postMarker = formatReviewMarker(expectedSha, {
    logicalHash: job.logicalHash,
    jobId: job.jobId,
  })
  const body = buildReviewBody({
    score: analysis.score,
    summary: analysis.summary,
    findings: validated.accepted,
    commitSha: expectedSha,
    logicalHash: job.logicalHash,
    jobId: job.jobId,
    coverage,
  })

  if (deps.onBeforePost) {
    const allowed = await deps.onBeforePost({
      postMarker,
      snapshotMode,
      score: analysis.score,
      issuesCount: validated.accepted.length,
      rejectedFindingsCount: validated.rejected.length,
      coverage,
      truncatedDiff,
    })
    if (!allowed) {
      return { kind: 'lease_lost' }
    }
  }

  // 8. Dispatch advisory-only, commit-pinned review POST.
  try {
    const posted = await deps.github.createPullRequestReview(
      target,
      {
        commitId: expectedSha,
        body,
        event,
      },
      signal
    )

    return {
      kind: 'succeeded',
      outcome: 'review_posted',
      remoteReviewId: posted.id,
      snapshotMode,
      score: analysis.score,
      issuesCount: validated.accepted.length,
      rejectedFindingsCount: validated.rejected.length,
      coverage,
      reviewEvent: event,
      truncatedDiff,
    }
  } catch (err) {
    if (isDefinitiveNonWriteError(err)) {
      const appErr = err as AppError
      return {
        kind: 'post_rejected',
        errorCode: appErr.code,
        errorMessage: appErr.message,
      }
    }

    const errorCode = err instanceof AppError ? err.code : 'POST_OUTCOME_UNCERTAIN'
    const errorMessage =
      err instanceof Error
        ? `Ambiguous review POST outcome (${err.message}); reconciliation required before any retry`
        : 'Ambiguous review POST outcome; reconciliation required before any retry'
    return {
      kind: 'uncertain',
      outcome: 'post_uncertain',
      errorCode,
      errorMessage,
    }
  }
}
