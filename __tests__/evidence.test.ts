import { buildBoundedDiff } from '../src/github/diff'
import {
  buildCoverageReport,
  buildDiffIndex,
  buildGitHubEvidenceUrl,
  normalizeRepoRelativePath,
  parsePatchNewLines,
  validateAndLinkFindings,
} from '../src/github/evidence'

const SHA = '1234567890abcdef1234567890abcdef12345678'

describe('evidence parsing, validation, and coverage reporting', () => {
  it('parses unified diff hunk headers into exact new-file line numbers', () => {
    const patch = [
      '@@ -10,4 +20,5 @@',
      ' context 20',
      '-removed old',
      '+added 21',
      '+added 22',
      ' context 23',
      ' context 24',
    ].join('\n')

    const parsed = parsePatchNewLines(patch)
    expect(Array.from(parsed.visibleNewLines).sort((a, b) => a - b)).toEqual([20, 21, 22, 23, 24])
    expect(parsed.hunks).toEqual([{ newStart: 20, newEnd: 24 }])
  })

  it('rejects absolute paths, path traversal, and backslashes', () => {
    expect(normalizeRepoRelativePath('/etc/passwd')).toBeNull()
    expect(normalizeRepoRelativePath('../secret.ts')).toBeNull()
    expect(normalizeRepoRelativePath('src/../secret.ts')).toBeNull()
    expect(normalizeRepoRelativePath('src\\win.ts')).toBeNull()
    expect(normalizeRepoRelativePath('./src/ok.ts')).toBe('src/ok.ts')
  })

  it('links valid findings with app-generated commit-bound URLs and rejects invalid references', () => {
    const bounded = buildBoundedDiff([
      {
        filename: 'src/auth.ts',
        status: 'modified',
        additions: 2,
        deletions: 0,
        patch: '@@ -1,1 +1,3 @@\n const a = 1\n+const sql = `SELECT ${x}`\n+db.query(sql)\n',
      },
      {
        filename: 'assets/logo.png',
        status: 'added',
        additions: 0,
        deletions: 0,
        patch: undefined,
      },
      {
        filename: 'gen/big.json',
        status: 'modified',
        additions: 900,
        deletions: 100,
        patch: undefined,
      },
    ])

    const index = buildDiffIndex(bounded.entries)
    const validated = validateAndLinkFindings(
      [
        {
          file: 'src/auth.ts',
          startLine: 2,
          endLine: 3,
          category: 'security',
          severity: 'critical',
          description: 'SQL injection',
          impact: 'Data exposure',
          suggestion: 'Use parameterized query',
        },
        {
          file: '../escape.ts',
          startLine: 1,
          endLine: 1,
          category: 'bug',
          severity: 'warning',
          description: 'Traversal path',
          impact: 'N/A',
          suggestion: 'Fix path',
        },
        {
          file: 'src/missing.ts',
          startLine: 1,
          endLine: 1,
          category: 'bug',
          severity: 'warning',
          description: 'Invented file',
          impact: 'N/A',
          suggestion: 'Fix file',
        },
        {
          file: 'src/auth.ts',
          startLine: 50,
          endLine: 52,
          category: 'bug',
          severity: 'warning',
          description: 'Line outside hunk',
          impact: 'N/A',
          suggestion: 'Fix line',
        },
      ],
      index,
      { owner: 'acme', repo: 'web', commitSha: SHA }
    )

    expect(validated.accepted).toHaveLength(1)
    expect(validated.accepted[0].evidence.ref).toBe('src/auth.ts#L2-L3')
    expect(validated.accepted[0].evidence.url).toBe(
      buildGitHubEvidenceUrl({
        owner: 'acme',
        repo: 'web',
        commitSha: SHA,
        file: 'src/auth.ts',
        startLine: 2,
        endLine: 3,
      })
    )
    expect(validated.rejected).toHaveLength(3)
    expect(validated.rejectedReasons).toEqual({
      invalid_path: 1,
      unknown_file: 1,
      unseen_line: 1,
    })

    const coverage = buildCoverageReport({
      snapshotMode: 'immutable_compare',
      totalFilesDiscovered: 3,
      filesIncluded: bounded.includedFiles,
      filesExcluded: bounded.skippedFiles,
      missingPatchFiles: bounded.missingPatchFiles,
      binaryFiles: bounded.binaryFiles,
      truncatedFiles: bounded.truncatedFiles,
      rejectedFindingsCount: validated.rejected.length,
      rejectedFindingsReasons: validated.rejectedReasons,
      incompleteReasons: [],
    })

    expect(coverage.status).toBe('partial')
    expect(coverage.binaryFiles).toEqual(['assets/logo.png'])
    expect(coverage.missingPatchFiles).toEqual(['gen/big.json'])
    expect(coverage.rejectedFindingsCount).toBe(3)
    expect(coverage.incompleteReasons).toEqual(
      expect.arrayContaining(['binary_files', 'missing_patches', 'rejected_finding_references'])
    )
  })
})
