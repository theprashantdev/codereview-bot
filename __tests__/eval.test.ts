import fs from 'fs'
import os from 'os'
import path from 'path'
import { runEvaluation } from '../eval/runner'

describe('reproducible evaluation runner', () => {
  it('scores all offline benchmark fixtures deterministically with full coverage and 0 clean false positives', async () => {
    const summary = await runEvaluation({ mode: 'offline-fixture' })
    expect(summary.mode).toBe('offline-fixture')
    expect(summary.fixturesRun).toBe(7)
    expect(summary.matchedTargetFindings).toBe(6)
    expect(summary.missedTargetFindings).toBe(0)
    expect(summary.unsupportedFindings).toBe(0)
    expect(summary.invalidEvidenceReferences).toBe(0)
    expect(summary.cleanControlFalsePositives).toBe(0)
    expect(summary.fullCoverageFixtures).toBe(7)
    expect(summary.partialCoverageFixtures).toBe(0)
  })

  it('counts invalid evidence references and marks partial coverage on hallucinated outputs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codereview-eval-test-'))
    const suitePath = path.join(tmpDir, 'bad-suite.json')
    try {
      fs.writeFileSync(
        suitePath,
        JSON.stringify({
          benchmarkVersion: 'test',
          description: 'test',
          fixtures: [
            {
              id: 'hallucinated',
              title: 'bad ref',
              category: 'bug',
              owner: 'acme',
              repo: 'app',
              pullNumber: 1,
              baseSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              headSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              isCleanControl: true,
              files: [
                {
                  filename: 'src/a.ts',
                  status: 'added',
                  additions: 1,
                  deletions: 0,
                  patch: '@@ -0,0 +1,1 @@\n+export const x = 1\n',
                },
              ],
              expectedFindings: [],
              mockOfflineResponse: {
                score: 5,
                summary: 'Hallucinated finding',
                issues: [
                  {
                    file: 'src/a.ts',
                    startLine: 99,
                    endLine: 99,
                    category: 'bug',
                    severity: 'warning',
                    description: 'Bad line',
                    impact: 'None',
                    suggestion: 'None',
                  },
                ],
              },
            },
          ],
        })
      )

      const summary = await runEvaluation({ mode: 'offline-fixture', suitePath })
      expect(summary.invalidEvidenceReferences).toBe(1)
      expect(summary.cleanControlFalsePositives).toBe(0)
      expect(summary.partialCoverageFixtures).toBe(1)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
