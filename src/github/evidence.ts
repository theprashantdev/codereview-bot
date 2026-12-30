import type { ReviewIssue } from '../ai/schema'
import type { SnapshotMode } from '../queue/store'
import type { DiffFile } from './diff'
import { sanitizeFilename } from '../utils/sanitize'

export interface DiffHunkRange {
  newStart: number
  newEnd: number
}

export interface IndexedFileDiff {
  filename: string
  visibleNewLines: Set<number>
  hunks: DiffHunkRange[]
  hasPatch: boolean
  binary: boolean
  truncated: boolean
}

export interface DiffIndex {
  files: Map<string, IndexedFileDiff>
}

export type FindingRejectionReason =
  | 'invalid_path'
  | 'unknown_file'
  | 'unseen_file'
  | 'invalid_line_range'
  | 'unseen_line'

export interface EvidenceReference {
  ref: string
  file: string
  startLine: number
  endLine: number
  commitSha: string
  url: string
}

export interface ValidatedFinding extends ReviewIssue {
  evidence: EvidenceReference
}

export interface RejectedFinding {
  file: string
  startLine: number
  endLine: number
  category: ReviewIssue['category']
  severity: ReviewIssue['severity']
  reason: FindingRejectionReason
}

export interface FindingValidationResult {
  accepted: ValidatedFinding[]
  rejected: RejectedFinding[]
  rejectedReasons: Record<string, number>
}

export interface ReviewCoverage {
  status: 'full_supported_input' | 'partial'
  snapshotMode: SnapshotMode
  totalFilesDiscovered: number
  filesIncluded: string[]
  filesExcluded: string[]
  missingPatchFiles: string[]
  binaryFiles: string[]
  truncatedFiles: string[]
  rejectedFindingsCount: number
  rejectedFindingsReasons: Record<string, number>
  incompleteReasons: string[]
}

const COMMIT_SHA_REGEX = /^[0-9a-f]{40}$/i
const HUNK_HEADER_REGEX = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,(\d+))?\s+@@/
const MAX_LINE_SPAN = 200
const KNOWN_BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.pdf',
  '.zip',
  '.gz',
  '.tar',
  '.tgz',
  '.wasm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.mp3',
  '.mp4',
  '.mov',
  '.avi',
  '.bin',
  '.sqlite',
  '.db',
])

export function isLikelyBinaryFile(file: DiffFile): boolean {
  if (file.status === 'removed') return false
  if (file.patch && file.patch.length > 0) return false
  const lower = file.filename.toLowerCase()
  const dot = lower.lastIndexOf('.')
  if (dot >= 0 && KNOWN_BINARY_EXTENSIONS.has(lower.slice(dot))) {
    return true
  }
  return false
}

export function normalizeRepoRelativePath(input: string): string | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (!trimmed || trimmed.length > 300) return null
  if (trimmed.includes('\0') || /[\r\n]/.test(trimmed)) return null
  if (trimmed.startsWith('/') || trimmed.includes('\\')) return null
  if (/^[A-Za-z]:/.test(trimmed)) return null

  const normalized = trimmed.replace(/^\.\//, '')
  const segments = normalized.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    return null
  }
  return segments.join('/')
}

export function parsePatchNewLines(patch: string): {
  visibleNewLines: Set<number>
  hunks: DiffHunkRange[]
} {
  const visibleNewLines = new Set<number>()
  const hunks: DiffHunkRange[] = []
  const lines = patch.split(/\r?\n/)

  let currentNewLine: number | null = null
  let currentHunkStart: number | null = null
  let currentHunkEnd: number | null = null

  const flushHunk = () => {
    if (currentHunkStart !== null && currentHunkEnd !== null && currentHunkEnd >= currentHunkStart) {
      hunks.push({ newStart: currentHunkStart, newEnd: currentHunkEnd })
    }
    currentHunkStart = null
    currentHunkEnd = null
  }

  for (const line of lines) {
    const header = HUNK_HEADER_REGEX.exec(line)
    if (header) {
      flushHunk()
      const start = Number(header[1])
      const count = header[2] === undefined ? 1 : Number(header[2])
      currentNewLine = start
      if (count > 0) {
        currentHunkStart = start
        currentHunkEnd = start - 1
      }
      continue
    }

    if (currentNewLine === null) continue
    if (line.startsWith('+') && !line.startsWith('+++')) {
      visibleNewLines.add(currentNewLine)
      if (currentHunkStart !== null) {
        currentHunkEnd = currentNewLine
      }
      currentNewLine += 1
    } else if (line.startsWith(' ')) {
      visibleNewLines.add(currentNewLine)
      if (currentHunkStart !== null) {
        currentHunkEnd = currentNewLine
      }
      currentNewLine += 1
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      // Deletion exists only in old revision; new-file line number does not advance.
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file"
    }
  }

  flushHunk()
  return { visibleNewLines, hunks }
}

export function buildDiffIndex(
  entries: Array<{
    filename: string
    patch?: string
    hasPatch: boolean
    binary: boolean
    truncated: boolean
  }>
): DiffIndex {
  const files = new Map<string, IndexedFileDiff>()
  for (const entry of entries) {
    const safeName = normalizeRepoRelativePath(sanitizeFilename(entry.filename))
    if (!safeName) continue

    const parsed =
      entry.hasPatch && !entry.binary && entry.patch
        ? parsePatchNewLines(entry.patch)
        : { visibleNewLines: new Set<number>(), hunks: [] }

    files.set(safeName, {
      filename: safeName,
      visibleNewLines: parsed.visibleNewLines,
      hunks: parsed.hunks,
      hasPatch: entry.hasPatch,
      binary: entry.binary,
      truncated: entry.truncated,
    })
  }
  return { files }
}

export function buildGitHubEvidenceUrl(params: {
  owner: string
  repo: string
  commitSha: string
  file: string
  startLine: number
  endLine: number
}): string {
  const encodedPath = params.file
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  const anchor =
    params.endLine > params.startLine
      ? `#L${params.startLine}-L${params.endLine}`
      : `#L${params.startLine}`
  return `https://github.com/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/blob/${params.commitSha.toLowerCase()}/${encodedPath}${anchor}`
}

export function validateAndLinkFindings(
  findings: ReviewIssue[],
  diffIndex: DiffIndex,
  context: { owner: string; repo: string; commitSha: string }
): FindingValidationResult {
  if (!COMMIT_SHA_REGEX.test(context.commitSha)) {
    throw new Error('Invalid commit SHA for evidence linking')
  }
  const normalizedSha = context.commitSha.toLowerCase()

  const accepted: ValidatedFinding[] = []
  const rejected: RejectedFinding[] = []
  const rejectedReasons: Record<string, number> = {}

  const recordRejection = (finding: ReviewIssue, reason: FindingRejectionReason) => {
    rejected.push({
      file: finding.file,
      startLine: finding.startLine,
      endLine: finding.endLine,
      category: finding.category,
      severity: finding.severity,
      reason,
    })
    rejectedReasons[reason] = (rejectedReasons[reason] ?? 0) + 1
  }

  for (const finding of findings) {
    const normalizedFile = normalizeRepoRelativePath(finding.file)
    if (!normalizedFile) {
      recordRejection(finding, 'invalid_path')
      continue
    }

    const indexed = diffIndex.files.get(normalizedFile)
    if (!indexed) {
      recordRejection(finding, 'unknown_file')
      continue
    }

    if (!indexed.hasPatch || indexed.binary || indexed.visibleNewLines.size === 0) {
      recordRejection(finding, 'unseen_file')
      continue
    }

    if (
      !Number.isInteger(finding.startLine) ||
      !Number.isInteger(finding.endLine) ||
      finding.startLine < 1 ||
      finding.endLine < finding.startLine ||
      finding.endLine - finding.startLine > MAX_LINE_SPAN
    ) {
      recordRejection(finding, 'invalid_line_range')
      continue
    }

    let allLinesVisible = true
    for (let line = finding.startLine; line <= finding.endLine; line += 1) {
      if (!indexed.visibleNewLines.has(line)) {
        allLinesVisible = false
        break
      }
    }

    if (!allLinesVisible) {
      recordRejection(finding, 'unseen_line')
      continue
    }

    const ref =
      finding.endLine > finding.startLine
        ? `${normalizedFile}#L${finding.startLine}-L${finding.endLine}`
        : `${normalizedFile}#L${finding.startLine}`

    accepted.push({
      ...finding,
      file: normalizedFile,
      evidence: {
        ref,
        file: normalizedFile,
        startLine: finding.startLine,
        endLine: finding.endLine,
        commitSha: normalizedSha,
        url: buildGitHubEvidenceUrl({
          owner: context.owner,
          repo: context.repo,
          commitSha: normalizedSha,
          file: normalizedFile,
          startLine: finding.startLine,
          endLine: finding.endLine,
        }),
      },
    })
  }

  return { accepted, rejected, rejectedReasons }
}

export function buildCoverageReport(input: {
  snapshotMode: SnapshotMode
  totalFilesDiscovered: number
  filesIncluded: string[]
  filesExcluded: string[]
  missingPatchFiles: string[]
  binaryFiles: string[]
  truncatedFiles: string[]
  rejectedFindingsCount: number
  rejectedFindingsReasons: Record<string, number>
  incompleteReasons: string[]
}): ReviewCoverage {
  const reasons = new Set<string>(input.incompleteReasons)
  if (input.filesExcluded.length > 0) reasons.add('files_excluded')
  if (input.missingPatchFiles.length > 0) reasons.add('missing_patches')
  if (input.binaryFiles.length > 0) reasons.add('binary_files')
  if (input.truncatedFiles.length > 0) reasons.add('truncated_content')
  if (input.rejectedFindingsCount > 0) reasons.add('rejected_finding_references')

  const isFull =
    input.snapshotMode === 'immutable_compare' &&
    reasons.size === 0 &&
    input.filesExcluded.length === 0 &&
    input.missingPatchFiles.length === 0 &&
    input.binaryFiles.length === 0 &&
    input.truncatedFiles.length === 0 &&
    input.rejectedFindingsCount === 0

  return {
    status: isFull ? 'full_supported_input' : 'partial',
    snapshotMode: input.snapshotMode,
    totalFilesDiscovered: input.totalFilesDiscovered,
    filesIncluded: [...input.filesIncluded],
    filesExcluded: [...input.filesExcluded],
    missingPatchFiles: [...input.missingPatchFiles],
    binaryFiles: [...input.binaryFiles],
    truncatedFiles: [...input.truncatedFiles],
    rejectedFindingsCount: input.rejectedFindingsCount,
    rejectedFindingsReasons: { ...input.rejectedFindingsReasons },
    incompleteReasons: Array.from(reasons),
  }
}
