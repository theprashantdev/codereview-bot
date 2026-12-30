import fs from 'node:fs'
import path from 'node:path'
import { analyzeCode, parseAndValidateAnalysisResponse, type ReviewAnalysis } from '../src/ai/analyze'
import type { DiffFile } from '../src/github/diff'
import { buildBoundedDiff } from '../src/github/diff'
import {
  buildCoverageReport,
  buildDiffIndex,
  validateAndLinkFindings,
} from '../src/github/evidence'
import { createLogger } from '../src/utils/logger'

interface ExpectedFinding {
  file: string
  startLine: number
  endLine: number
  category: string
  summary: string
}

interface BenchmarkFixture {
  id: string
  title: string
  category: string
  owner: string
  repo: string
  pullNumber: number
  baseSha: string
  headSha: string
  isCleanControl: boolean
  files: DiffFile[]
  expectedFindings: ExpectedFinding[]
  mockOfflineResponse: ReviewAnalysis
}

interface BenchmarkSuite {
  benchmarkVersion: string
  description: string
  fixtures: BenchmarkFixture[]
}

export interface FixtureEvalResult {
  id: string
  isCleanControl: boolean
  coverageStatus: 'full_supported_input' | 'partial'
  matchedTargetFindings: number
  missedTargetFindings: number
  unsupportedFindings: number
  invalidEvidenceReferences: number
  cleanControlFalsePositives: number
  durationMs: number
  error?: string
}

export interface EvalSummary {
  mode: 'offline-fixture' | 'live-provider'
  benchmarkVersion: string
  model?: string
  fixturesRun: number
  matchedTargetFindings: number
  missedTargetFindings: number
  unsupportedFindings: number
  invalidEvidenceReferences: number
  cleanControlFalsePositives: number
  fullCoverageFixtures: number
  partialCoverageFixtures: number
  totalDurationMs: number
  results: FixtureEvalResult[]
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart <= bEnd && bStart <= aEnd
}

export async function runEvaluation(options: {
  mode: 'offline-fixture' | 'live-provider'
  suitePath?: string
  apiKey?: string
  model?: string
}): Promise<EvalSummary> {
  const suitePath =
    options.suitePath ?? path.resolve(process.cwd(), 'eval', 'fixtures', 'benchmark.json')
  const suite = JSON.parse(fs.readFileSync(suitePath, 'utf8')) as BenchmarkSuite
  const logger = createLogger({ silent: true })

  const results: FixtureEvalResult[] = []
  let matchedTotal = 0
  let missedTotal = 0
  let unsupportedTotal = 0
  let invalidRefsTotal = 0
  let cleanFpTotal = 0
  let fullCoverageCount = 0
  let partialCoverageCount = 0

  const suiteStart = Date.now()

  for (const fixture of suite.fixtures) {
    const start = Date.now()
    const bounded = buildBoundedDiff(fixture.files, {
      maxChars: 12_000,
      maxIncludedFiles: 50,
      maxFilePatchChars: 4_000,
    })
    const diffIndex = buildDiffIndex(bounded.entries)

    let analysis: ReviewAnalysis
    try {
      if (options.mode === 'offline-fixture') {
        analysis = parseAndValidateAnalysisResponse({
          choices: [{ message: { content: JSON.stringify(fixture.mockOfflineResponse) } }],
        })
      } else {
        if (!options.apiKey) {
          throw new Error('OPENROUTER_API_KEY is required for live-provider evaluation')
        }
        analysis = await analyzeCode(bounded.diff, options.apiKey, options.model ?? 'openai/gpt-4o-mini', {
          logger,
        })
      }
    } catch (err) {
      results.push({
        id: fixture.id,
        isCleanControl: fixture.isCleanControl,
        coverageStatus: 'partial',
        matchedTargetFindings: 0,
        missedTargetFindings: fixture.expectedFindings.length,
        unsupportedFindings: 0,
        invalidEvidenceReferences: 0,
        cleanControlFalsePositives: 0,
        durationMs: Date.now() - start,
        error: err instanceof Error ? err.message : 'Evaluation failure',
      })
      missedTotal += fixture.expectedFindings.length
      partialCoverageCount += 1
      continue
    }

    const validated = validateAndLinkFindings(analysis.issues, diffIndex, {
      owner: fixture.owner,
      repo: fixture.repo,
      commitSha: fixture.headSha,
    })

    const coverage = buildCoverageReport({
      snapshotMode: 'immutable_compare',
      totalFilesDiscovered: fixture.files.length,
      filesIncluded: bounded.includedFiles,
      filesExcluded: bounded.skippedFiles,
      missingPatchFiles: bounded.missingPatchFiles,
      binaryFiles: bounded.binaryFiles,
      truncatedFiles: bounded.truncatedFiles,
      rejectedFindingsCount: validated.rejected.length,
      rejectedFindingsReasons: validated.rejectedReasons,
      incompleteReasons: [],
    })

    const matchedTargets = new Set<number>()
    let unsupported = 0

    for (const finding of validated.accepted) {
      const targetIdx = fixture.expectedFindings.findIndex(
        (target, idx) =>
          !matchedTargets.has(idx) &&
          target.file === finding.file &&
          target.category === finding.category &&
          rangesOverlap(finding.startLine, finding.endLine, target.startLine, target.endLine)
      )
      if (targetIdx >= 0) {
        matchedTargets.add(targetIdx)
      } else {
        unsupported += 1
      }
    }

    const matched = matchedTargets.size
    const missed = fixture.expectedFindings.length - matched
    const cleanFp = fixture.isCleanControl ? validated.accepted.length : 0
    const invalidRefs = validated.rejected.length

    matchedTotal += matched
    missedTotal += missed
    unsupportedTotal += unsupported
    invalidRefsTotal += invalidRefs
    cleanFpTotal += cleanFp
    if (coverage.status === 'full_supported_input') fullCoverageCount += 1
    else partialCoverageCount += 1

    results.push({
      id: fixture.id,
      isCleanControl: fixture.isCleanControl,
      coverageStatus: coverage.status,
      matchedTargetFindings: matched,
      missedTargetFindings: missed,
      unsupportedFindings: unsupported,
      invalidEvidenceReferences: invalidRefs,
      cleanControlFalsePositives: cleanFp,
      durationMs: Date.now() - start,
    })
  }

  return {
    mode: options.mode,
    benchmarkVersion: suite.benchmarkVersion,
    model: options.mode === 'live-provider' ? options.model ?? 'openai/gpt-4o-mini' : undefined,
    fixturesRun: results.length,
    matchedTargetFindings: matchedTotal,
    missedTargetFindings: missedTotal,
    unsupportedFindings: unsupportedTotal,
    invalidEvidenceReferences: invalidRefsTotal,
    cleanControlFalsePositives: cleanFpTotal,
    fullCoverageFixtures: fullCoverageCount,
    partialCoverageFixtures: partialCoverageCount,
    totalDurationMs: Date.now() - suiteStart,
    results,
  }
}

async function main(): Promise<void> {
  const isLive = process.argv.includes('--live')
  if (isLive) {
    if (process.env.ALLOW_LIVE_EVAL !== 'true' || !process.env.OPENROUTER_API_KEY) {
      console.error(
        'Live evaluation requires ALLOW_LIVE_EVAL=true and OPENROUTER_API_KEY to be set explicitly.'
      )
      process.exit(1)
    }
  }

  const summary = await runEvaluation({
    mode: isLive ? 'live-provider' : 'offline-fixture',
    apiKey: isLive ? process.env.OPENROUTER_API_KEY : undefined,
    model: isLive ? process.env.OPENROUTER_MODEL || 'openai/gpt-4o-mini' : undefined,
  })

  console.log('CodeReview Bot — Reproducible Evaluation Runner')
  console.log('===============================================')
  console.log(`Mode: ${summary.mode} (benchmark v${summary.benchmarkVersion})`)
  if (summary.mode === 'offline-fixture') {
    console.log(
      'NOTE: Offline mode exercises application logic, diff parsing, evidence validation, and scoring with deterministic fixture responses. It is NOT evidence of real LLM accuracy.'
    )
  } else {
    console.log(`Model: ${summary.model}`)
  }
  console.log('-----------------------------------------------')

  for (const r of summary.results) {
    const status = r.error ? `ERROR (${r.error})` : `coverage=${r.coverageStatus}`
    console.log(
      `[${r.id}] matched=${r.matchedTargetFindings} missed=${r.missedTargetFindings} unsupported=${r.unsupportedFindings} invalidRefs=${r.invalidEvidenceReferences} cleanFP=${r.cleanControlFalsePositives} ${status} (${r.durationMs}ms)`
    )
  }

  console.log('-----------------------------------------------')
  console.log(
    `Totals: fixtures=${summary.fixturesRun} matched=${summary.matchedTargetFindings} missed=${summary.missedTargetFindings} unsupported=${summary.unsupportedFindings} invalidRefs=${summary.invalidEvidenceReferences} cleanFP=${summary.cleanControlFalsePositives} fullCoverage=${summary.fullCoverageFixtures} partialCoverage=${summary.partialCoverageFixtures} durationMs=${summary.totalDurationMs}`
  )
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Evaluation runner failed:', err instanceof Error ? err.message : 'Unknown error')
    process.exit(1)
  })
}
