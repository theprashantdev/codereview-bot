import { sanitizeFilename } from '../utils/sanitize'
import { isLikelyBinaryFile } from './evidence'

export interface DiffFile {
  filename: string
  status: string
  additions: number
  deletions: number
  patch?: string
}

export interface BoundedDiffOptions {
  maxChars?: number
  maxFilePatchChars?: number
  maxIncludedFiles?: number
}

export interface IncludedDiffEntry {
  filename: string
  patch?: string
  hasPatch: boolean
  binary: boolean
  truncated: boolean
}

export interface BoundedDiffResult {
  diff: string
  includedFiles: string[]
  skippedFiles: string[]
  removedFiles: string[]
  missingPatchFiles: string[]
  binaryFiles: string[]
  truncatedFiles: string[]
  entries: IncludedDiffEntry[]
  truncated: boolean
  truncationReasons: string[]
}

export function truncateDiff(files: DiffFile[], maxChars = 12000): string {
  const lines: string[] = []
  let total = 0
  for (const file of files) {
    if (file.status === 'removed') continue
    const safeName = sanitizeFilename(file.filename)
    const entry = `\n--- ${safeName} ---\n${file.patch || '(binary or no patch)'}\n`
    if (total + entry.length > maxChars) break
    lines.push(entry)
    total += entry.length
  }
  return lines.join('')
}

export function buildBoundedDiff(
  files: DiffFile[],
  options: BoundedDiffOptions = {}
): BoundedDiffResult {
  const maxChars = options.maxChars ?? 12_000
  const maxFilePatchChars = options.maxFilePatchChars ?? 4_000
  const maxIncludedFiles = options.maxIncludedFiles ?? 50

  const lines: string[] = []
  const includedFiles: string[] = []
  const skippedFiles: string[] = []
  const removedFiles: string[] = []
  const missingPatchFiles: string[] = []
  const binaryFiles: string[] = []
  const truncatedFiles: string[] = []
  const entries: IncludedDiffEntry[] = []
  const reasons = new Set<string>()
  let total = 0

  for (const file of files) {
    const safeName = sanitizeFilename(file.filename)
    if (file.status === 'removed') {
      removedFiles.push(safeName)
      continue
    }

    const binary = isLikelyBinaryFile(file)
    const hasPatch = typeof file.patch === 'string' && file.patch.length > 0

    if (binary) {
      binaryFiles.push(safeName)
      skippedFiles.push(safeName)
      reasons.add('binary_files')
      continue
    }

    if (!hasPatch) {
      missingPatchFiles.push(safeName)
      skippedFiles.push(safeName)
      reasons.add('missing_patches')
      continue
    }

    if (includedFiles.length >= maxIncludedFiles) {
      skippedFiles.push(safeName)
      reasons.add(`max_included_files:${maxIncludedFiles}`)
      continue
    }

    let patch = file.patch!
    let fileTruncated = false
    if (patch.length > maxFilePatchChars) {
      // Truncate on a newline boundary when possible so partial hunk lines are not corrupted.
      const slice = patch.slice(0, maxFilePatchChars)
      const lastNewline = slice.lastIndexOf('\n')
      patch = lastNewline > 0 ? slice.slice(0, lastNewline) : slice
      fileTruncated = true
      reasons.add(`file_patch_truncated:${maxFilePatchChars}`)
    }

    const entryText = `\n--- ${safeName} ---\n${patch}${fileTruncated ? `\n... [file patch truncated at ${maxFilePatchChars} chars]` : ''}\n`
    if (total + entryText.length > maxChars) {
      skippedFiles.push(safeName)
      reasons.add(`max_diff_chars:${maxChars}`)
      continue
    }

    lines.push(entryText)
    includedFiles.push(safeName)
    if (fileTruncated) {
      truncatedFiles.push(safeName)
    }
    entries.push({
      filename: safeName,
      patch,
      hasPatch: true,
      binary: false,
      truncated: fileTruncated,
    })
    total += entryText.length
  }

  return {
    diff: lines.join(''),
    includedFiles,
    skippedFiles,
    removedFiles,
    missingPatchFiles,
    binaryFiles,
    truncatedFiles,
    entries,
    truncated: reasons.size > 0,
    truncationReasons: Array.from(reasons),
  }
}
