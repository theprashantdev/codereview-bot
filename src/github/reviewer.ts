import { Octokit } from '@octokit/rest'
import type { ReviewCoverage, ValidatedFinding } from './evidence'
import { sanitizeBlockquoteMarkdown, sanitizeSingleLineMarkdown } from '../utils/sanitize'

export interface ReviewBodyOptions {
  score: number
  summary: string
  findings: ValidatedFinding[]
  commitSha?: string
  logicalHash?: string
  jobId?: string
  coverage?: ReviewCoverage
}

export interface ParsedReviewMarker {
  sha: string
  logicalHash: string | null
  jobId: string | null
}

const COMMIT_SHA_REGEX = /^[0-9a-f]{40}$/i
const SAFE_JOB_ID_REGEX = /^[A-Za-z0-9_-]{1,80}$/
const SAFE_LOGICAL_HASH_REGEX = /^[0-9a-f]{16,64}$/i
const MARKER_REGEX =
  /<!--\s*codereview-bot:sha=([0-9a-f]{40})(?::key=([0-9a-f]{16,64}))?(?::job=([A-Za-z0-9_-]{1,80}))?\s*-->/i

export function formatReviewMarker(
  commitSha: string,
  options: { logicalHash?: string; jobId?: string } | string = {}
): string {
  if (!COMMIT_SHA_REGEX.test(commitSha)) {
    throw new Error('Invalid commit SHA format for review marker')
  }
  const normalizedSha = commitSha.toLowerCase()
  const opts = typeof options === 'string' ? { jobId: options } : options
  const parts = [`sha=${normalizedSha}`]

  if (opts.logicalHash && SAFE_LOGICAL_HASH_REGEX.test(opts.logicalHash)) {
    parts.push(`key=${opts.logicalHash.toLowerCase()}`)
  }
  if (opts.jobId && SAFE_JOB_ID_REGEX.test(opts.jobId)) {
    parts.push(`job=${opts.jobId}`)
  }
  return `<!-- codereview-bot:${parts.join(':')} -->`
}

export function extractReviewMarker(body: string | null | undefined): ParsedReviewMarker | null {
  if (typeof body !== 'string' || !body) return null
  const match = MARKER_REGEX.exec(body)
  if (!match) return null
  return {
    sha: match[1].toLowerCase(),
    logicalHash: match[2] ? match[2].toLowerCase() : null,
    jobId: match[3] ?? null,
  }
}

export function extractReviewMarkerSha(body: string | null | undefined): string | null {
  return extractReviewMarker(body)?.sha ?? null
}

// Trusted bot identity is mandatory: matching logical marker + commit SHA alone never confirms authorship.
export function matchesExistingBotReview(
  review: { body: string; commitId: string | null; userLogin: string | null },
  expected: { commitSha: string; logicalHash?: string; botLogin: string }
): boolean {
  if (typeof expected.botLogin !== 'string' || !expected.botLogin.trim()) {
    return false
  }
  if (!review.userLogin || review.userLogin.toLowerCase() !== expected.botLogin.trim().toLowerCase()) {
    return false
  }

  const marker = extractReviewMarker(review.body)
  if (!marker) return false

  const expectedSha = expected.commitSha.toLowerCase()
  if (marker.sha !== expectedSha) return false

  if (review.commitId && review.commitId.toLowerCase() !== expectedSha) {
    return false
  }

  if (expected.logicalHash) {
    if (!marker.logicalHash || marker.logicalHash !== expected.logicalHash.toLowerCase()) {
      return false
    }
  }

  return true
}

function formatFinding(item: ValidatedFinding): string {
  const location = sanitizeSingleLineMarkdown(item.evidence.ref, 320)
  const category = sanitizeSingleLineMarkdown(item.category, 32)
  const description = sanitizeSingleLineMarkdown(item.description, 1000)
  const impact = sanitizeSingleLineMarkdown(item.impact, 600)
  const suggestion = sanitizeSingleLineMarkdown(item.suggestion, 800)

  return [
    `- **[${category}] [\`${location}\`](${item.evidence.url})**: ${description}`,
    `  - *Impact:* ${impact}`,
    `  - *Suggested fix:* ${suggestion}`,
  ].join('\n')
}

function formatCoverageSection(coverage: ReviewCoverage): string {
  const label =
    coverage.status === 'full_supported_input'
      ? 'Full supported input coverage'
      : 'Partial coverage'

  const lines = [
    `\n### Analysis Coverage`,
    `- **Status:** ${label} (\`${coverage.snapshotMode}\`)`,
    `- **Files discovered / included / excluded:** ${coverage.totalFilesDiscovered} / ${coverage.filesIncluded.length} / ${coverage.filesExcluded.length}`,
  ]

  if (coverage.missingPatchFiles.length > 0) {
    lines.push(`- **Missing textual patches:** ${coverage.missingPatchFiles.length}`)
  }
  if (coverage.binaryFiles.length > 0) {
    lines.push(`- **Binary files (not inspected):** ${coverage.binaryFiles.length}`)
  }
  if (coverage.truncatedFiles.length > 0) {
    lines.push(`- **Truncated file patches:** ${coverage.truncatedFiles.length}`)
  }
  if (coverage.rejectedFindingsCount > 0) {
    lines.push(
      `- **Rejected ungrounded references:** ${coverage.rejectedFindingsCount} (${Object.entries(
        coverage.rejectedFindingsReasons
      )
        .map(([reason, count]) => `${reason}: ${count}`)
        .join(', ')})`
    )
  }
  if (coverage.incompleteReasons.length > 0) {
    lines.push(
      `- **Incomplete coverage reasons:** ${coverage.incompleteReasons.join(', ')}`
    )
  }

  lines.push(
    `- *Limitation:* Inspecting the diff does not guarantee discovery of every defect, and zero reported findings does not prove the code is safe or correct.`
  )

  return lines.join('\n')
}

export function buildReviewBody(options: ReviewBodyOptions): string {
  const { score, summary, findings, commitSha, logicalHash, jobId, coverage } = options
  const safeScore = Number.isFinite(score) ? Math.min(10, Math.max(0, score)) : 0
  const safeSummary = sanitizeBlockquoteMarkdown(summary, 1500)

  const critical = findings.filter((i) => i.severity === 'critical')
  const warnings = findings.filter((i) => i.severity === 'warning')
  const suggestions = findings.filter((i) => i.severity === 'suggestion')

  const sections: string[] = [
    `## CodeReview Bot Analysis`,
    `**Advisory Score: ${safeScore.toFixed(1)}/10**`,
  ]

  if (commitSha && COMMIT_SHA_REGEX.test(commitSha)) {
    sections.push(`Analyzed commit: \`${commitSha.toLowerCase().slice(0, 7)}\``)
  }

  sections.push(`> ${safeSummary}`)

  if (findings.length === 0) {
    sections.push(
      `\n*No evidence-linked issues were reported in the analyzed diff. This is not proof that the change is defect-free.*`
    )
  }

  if (critical.length) {
    sections.push(`\n### Critical Issues (${critical.length})\n${critical.map(formatFinding).join('\n')}`)
  }
  if (warnings.length) {
    sections.push(`\n### Warnings (${warnings.length})\n${warnings.map(formatFinding).join('\n')}`)
  }
  if (suggestions.length) {
    sections.push(
      `\n### Suggestions (${suggestions.length})\n${suggestions.map(formatFinding).join('\n')}`
    )
  }

  if (coverage) {
    sections.push(formatCoverageSection(coverage))
  }

  sections.push(
    `\n---\n*Advisory review only — automated output does not approve or block pull requests. Reviewed by [CodeReview Bot](https://github.com/theprashantdev/codereview-bot).*`
  )

  if (commitSha && COMMIT_SHA_REGEX.test(commitSha)) {
    sections.push(formatReviewMarker(commitSha, { logicalHash, jobId }))
  }

  return sections.filter(Boolean).join('\n')
}

// Initial release is strictly advisory-only: no model output, score, or severity may approve or block PRs.
export function selectReviewEvent(_findings?: ValidatedFinding[]): 'COMMENT' {
  return 'COMMENT'
}

export async function postReview(
  octokit: Octokit,
  owner: string,
  repo: string,
  pullNumber: number,
  options: ReviewBodyOptions
): Promise<{ id?: number }> {
  const body = buildReviewBody(options)
  const event = 'COMMENT' as const
  const res = await octokit.pulls.createReview({
    owner,
    repo,
    pull_number: pullNumber,
    body,
    event,
    ...(options.commitSha ? { commit_id: options.commitSha } : {}),
  })
  return { id: (res as { data?: { id?: number } })?.data?.id }
}
