import { buildBoundedDiff, truncateDiff } from '../src/github/diff'
import type { DiffFile } from '../src/github/diff'

const makeFile = (filename: string, patch: string, additions = 5, deletions = 2): DiffFile => ({
  filename,
  status: 'modified',
  additions,
  deletions,
  patch,
})

describe('truncateDiff', () => {
  it('includes all files when under the limit', () => {
    const files: DiffFile[] = [
      makeFile('a.ts', '+ const x = 1'),
      makeFile('b.ts', '+ const y = 2'),
    ]
    const result = truncateDiff(files)
    expect(result).toContain('a.ts')
    expect(result).toContain('b.ts')
  })

  it('skips removed files', () => {
    const files: DiffFile[] = [{ filename: 'deleted.ts', status: 'removed', additions: 0, deletions: 10, patch: '' }]
    const result = truncateDiff(files)
    expect(result).not.toContain('deleted.ts')
  })

  it('truncates when total length exceeds maxChars', () => {
    const bigPatch = 'x'.repeat(8000)
    const files: DiffFile[] = [
      makeFile('first.ts', bigPatch),
      makeFile('second.ts', bigPatch),
    ]
    const result = truncateDiff(files, 10000)
    expect(result).toContain('first.ts')
    expect(result).not.toContain('second.ts')
  })

  it('returns empty string for empty files array', () => {
    expect(truncateDiff([])).toBe('')
  })

  it('handles file with no patch gracefully', () => {
    const files: DiffFile[] = [makeFile('bin.ts', '')]
    const result = truncateDiff(files)
    expect(result).toContain('bin.ts')
  })
})

describe('buildBoundedDiff', () => {
  it('truncates oversized single file patches while keeping later smaller files', () => {
    const result = buildBoundedDiff(
      [
        makeFile('huge.ts', 'a'.repeat(500)),
        makeFile('small.ts', '+ const ok = true'),
      ],
      { maxChars: 600, maxFilePatchChars: 120, maxIncludedFiles: 10 }
    )
    expect(result.includedFiles).toEqual(['huge.ts', 'small.ts'])
    expect(result.truncated).toBe(true)
    expect(result.truncationReasons).toContain('file_patch_truncated:120')
  })

  it('tracks skipped files when maxIncludedFiles is reached', () => {
    const result = buildBoundedDiff(
      [makeFile('1.ts', '+1'), makeFile('2.ts', '+2'), makeFile('3.ts', '+3')],
      { maxIncludedFiles: 2 }
    )
    expect(result.includedFiles).toEqual(['1.ts', '2.ts'])
    expect(result.skippedFiles).toEqual(['3.ts'])
    expect(result.truncated).toBe(true)
  })

  it('strips control characters from filenames', () => {
    const result = buildBoundedDiff([makeFile('src/bad\u0000\nname.ts', '+1')])
    expect(result.includedFiles[0]).toBe('src/bad name.ts')
  })
})
