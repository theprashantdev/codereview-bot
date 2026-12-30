# CodeReview Bot

**Advisory, commit-pinned GitHub pull-request reviews built for reliable webhook delivery, deduplication, and crash recovery.**

[Quick Start](#quick-start-zero-credentials-required) · [Offline Demo Output](#sample-rendered-review-generated-by-npm-run-demo-pr-101) · [Architecture](#architecture) · [CI Evidence](#verification-evidence) · [Limitations](#known-limitations)

A TypeScript GitHub App webhook receiver and background worker that analyzes pull-request diffs with an LLM (via OpenRouter) and posts **advisory-only** `COMMENT` reviews grounded in visible diff lines.

> **Scope note:** CodeReview Bot never blocks pull requests (`event: "COMMENT"` only). Its deterministic offline demo and evaluation harness verify pipeline reliability — they are **not** evidence of real LLM review accuracy.

## Problem Solved

Naive webhook bots return `202 Accepted` and run unawaited handlers, log credentials or raw HTTP errors, trust unvalidated webhook and LLM JSON, deduplicate only by delivery ID, blindly repost after timeouts or crashes, allow LLM outputs to block PRs with `REQUEST_CHANGES`, trust unverified marker comments from any author, publish hallucinated file/line claims or LLM-invented URLs, and hide partial diff coverage.

### What This Repository Implements & Practical Use Case

For maintainers and small teams evaluating automated PR feedback on a single Node.js instance, this repository replaces fire-and-forget webhook scripts with:

- Signed ingress (`sha256=<64-hex>` timing-safe HMAC), size/content-type guards, and strict Zod validation.
- Durable single-node job storage (`FileJobStore`: temp file + `fsync` + atomic rename) with delivery and logical-review deduplication.
- Pre-dispatch POST intent persistence, trusted `BOT_LOGIN` marker verification, and `uncertain` outcome isolation instead of blind reposts.
- Immutable commit-range diffing (`compareCommitsWithBasehead`), hunk-grounded evidence validation, app-generated blob URLs, and truthful coverage disclosure.
- A deterministic 12-scenario offline demo, a 7-fixture reproducible evaluation harness, and `SIGKILL`-tested crash recovery.

## Architecture

```mermaid
flowchart TD
    GH["GitHub Webhook (POST /webhook)"] --> CT["Content-Type & Body Size Guard\n(415 / 413)"]
    CT --> HMAC["HMAC-SHA256 Verification\n(strict hex + timingSafeEqual)"]
    HMAC --> VAL["Header & Zod Payload Validation\n(X-GitHub-Event, X-GitHub-Delivery, PR schema)"]
    VAL --> STORE["FileJobStore (atomic temp + fsync + rename)\nDedup by deliveryId + logical key · Queue cap"]
    STORE -->|"202 Accepted / 200 Duplicate"| GH
    STORE --> WORKER["ReviewWorker\n(lease claim, heartbeat, expiry reclaim, reconcile)"]
    WORKER --> PR1["GitHub: Get PR Metadata\n(verify open & head SHA unchanged)"]
    PR1 --> MARKER["GitHub: Paginated Existing Reviews\n(require BOT_LOGIN + logical marker + SHA;\nincomplete or missing botLogin -> uncertain)"]
    MARKER --> FILES["GitHub: Immutable compareCommitsWithBasehead\n(or multi-page listFiles with revision checks)"]
    FILES --> DIFF["Bounded Diff Builder + Hunk Evidence Index\n(visible new-file lines, binary & missing-patch tracking)"]
    DIFF --> AI["OpenRouter Analyzer\n(untrusted data markers, timeout, max_tokens, strict Zod)"]
    AI --> EVID["Deterministic Evidence Validator & Coverage Report\n(reject invalid paths/unseen lines, app-generated blob URLs)"]
    EVID --> PR2["GitHub: Re-verify PR State & Head SHA"]
    PR2 -->|"Unchanged & open"| INTENT["Persist POST intent\n(postStatus=dispatching)"]
    INTENT --> POST["GitHub: createReview(event=COMMENT, commit_id=headSha)\nAmbiguous error or crash -> uncertain (reconcile)"]
    PR2 -->|"Changed or closed"| SKIP["Mark job stale_skipped\n(do not post review)"]
```

## Project Structure

```text
codereview-bot/
├── src/
│   ├── index.ts              # Process entrypoint, wiring, HTTP timeouts, graceful shutdown
│   ├── server.ts             # Express app factory (/health, /ready, /webhook)
│   ├── config.ts             # Zod-validated env config (requires BOT_LOGIN in live mode)
│   ├── errors.ts             # Error taxonomy, Retry-After parsing, provider error classifier
│   ├── webhook/
│   │   └── schema.ts         # Header and pull_request webhook Zod schemas
│   ├── ai/
│   │   ├── schema.ts         # OpenRouter envelope and strict evidence-linked finding schemas
│   │   └── analyze.ts        # OpenRouter provider, prompt boundary wrapper, strict validation
│   ├── github/
│   │   ├── app.ts            # GitHub App installation auth (configured timeout, retries=0)
│   │   ├── client.ts         # GitHubProvider interface + immutable compare + paginated Octokit
│   │   ├── diff.ts           # truncateDiff + bounded diff builder with binary/missing-patch tracking
│   │   ├── evidence.ts       # Unified-diff hunk parser, path/line validator, URL builder, coverage
│   │   └── reviewer.ts       # Advisory COMMENT, trusted-bot matcher, evidence & coverage rendering
│   ├── queue/
│   │   ├── identity.ts       # Logical review identity (installation, repo, PR, head, base, policy)
│   │   ├── store.ts          # Atomic file-backed JobStore (dedup, leases, post intent, fencing)
│   │   ├── processor.ts      # Job pipeline (identity gate, compare, evidence validation, post)
│   │   └── worker.ts         # Polling worker, heartbeat, expiry recovery, uncertain reconciliation
│   └── utils/
│       ├── hmac.ts           # Strict sha256=<64-hex> timing-safe HMAC verification
│       ├── logger.ts         # Structured JSON logger with secret/token/header redaction
│       └── sanitize.ts       # Control-char stripping, HTML/mention escaping, prompt delimiters
├── demo/
│   └── offline-demo.ts       # Credential-free deterministic demo covering 12 scenarios
├── eval/
│   ├── fixtures/
│   │   └── benchmark.json    # 7 version-controlled synthetic PR fixtures (incl. clean control)
│   └── runner.ts             # Evaluation runner (offline-fixture mode & opt-in live-provider mode)
├── __tests__/                # 12 suites (unit, integration, SIGKILL crash recovery, eval)
├── .github/workflows/ci.yml  # Credential-free CI pipeline (Node 24 + Docker build)
├── tsconfig.json             # Production build config (src/)
├── tsconfig.demo.json        # Demo & eval compile config (src/ + demo/ + eval/)
├── eslint.config.mjs         # ESLint flat config
├── jest.config.js            # ts-jest config
├── Dockerfile                # Multi-stage non-root production image (node:24-slim)
└── .env.example              # Environment variable template and defaults
```

## Quick Start (Zero Credentials Required)

Requires Node.js `>=22` (CI and Docker target supported LTS Node.js `24`).

```bash
git clone https://github.com/theprashantdev/codereview-bot.git
cd codereview-bot
npm ci
npm run demo
npm run eval
```

### Offline Demo (`npm run demo`)

Exercises the real Express server on `127.0.0.1`, HMAC verification, Zod validation, `FileJobStore`, `ReviewWorker`, `processReviewJob`, diff hunk parsing, evidence validation, and coverage rendering against mocked provider boundaries (zero external network calls).

12 verified scenarios:
1. Evidence-linked advisory review (`HTTP 202` → `succeeded`, `event=COMMENT`, `coverage=full_supported_input`, link `src/handler.ts#L11-L12`)
2. Duplicate delivery deduplication (`HTTP 200`, `duplicate: true`, same `jobId`)
3. Invalid signature rejection (`HTTP 401` before JSON parsing or queueing)
4. Malformed JSON and invalid payload schema rejection (`HTTP 400`)
5. Transient provider failure (`RATE_LIMITED`) and bounded retry recovery
6. Permanent failure (`UNAUTHORIZED`, stopped after 1 attempt)
7. Interrupted worker process and lease-expiry recovery after disk reload
8. Malformed AI response rejected by strict Zod schema (`INVALID_AI_RESPONSE`, no review posted)
9. Stale revision handling (`stale_skipped`, `stale_head_before_post`)
10. Invented file and line reference rejection (`accepted=0`, `rejected=2` — `unknown_file: 1`, `unseen_line: 1`, `coverage=partial`)
11. Partial coverage disclosure (`discovered=3`, `included=1`, `binary=1`, `missingPatch=1`, `coverage=partial`)
12. Clean control handling (`findings=0`, `coverage=full_supported_input`, explicit non-guarantee notice)

### Actual Offline Demo Summary (`npm run demo`, commit `19c0726`)

```text
CodeReview Bot — Deterministic Offline Demonstration
====================================================
[PASS] 1. Evidence-linked advisory review: HTTP 202 -> succeeded, event=COMMENT, coverage=full_supported_input, link=src/handler.ts#L11-L12
[PASS] 2. Duplicate delivery deduplication: HTTP 200 duplicate=true, same jobId=job_a660b75c-036d-48c3-bb01-b5811fca2644
[PASS] 3. Invalid signature rejection: HTTP 401 rejected before JSON parsing or queueing
[PASS] 4. Malformed event rejection: Malformed JSON -> HTTP 400; invalid schema -> HTTP 400
[PASS] 5. Transient failure & bounded recovery: Attempt 1 hit RATE_LIMITED -> Attempt 2 succeeded
[PASS] 6. Permanent failure: Stopped after 1 attempt: status=failed, code=UNAUTHORIZED
[PASS] 7. Interrupted process & lease recovery: reclaimedCount=1, attempts=2, status=succeeded
[PASS] 8. Malformed AI response: status=failed, code=INVALID_AI_RESPONSE, review posted=false
[PASS] 9. Stale revision handling: Expected 6666666, observed 7777777 -> stale_skipped (stale_head_before_post)
[PASS] 10. Invented file/line reference rejection: accepted=0, rejected=2 (unknown_file: 1, unseen_line: 1), coverage=partial
[PASS] 11. Partial coverage disclosure: discovered=3, included=1, binary=1, missingPatch=1, status=partial
[PASS] 12. Clean control handling: findings=0, coverage=full_supported_input, explicit non-guarantee notice included
----------------------------------------------------
Summary: 12/12 scenarios passed | reviews posted: 6 (expected 6: PR #101, #102, #104, #107, #108, #109)
```

### Sample Rendered Review (generated by `npm run demo`, PR #101)

```markdown
## CodeReview Bot Analysis
**Advisory Score: 4.0/10**
Analyzed commit: `1111111`
> One critical SQL injection issue detected.

### Critical Issues (1)
- **[security] [`src/handler.ts#L11-L12`](https://github.com/acme-demo/sample-service/blob/1111111111111111111111111111111111111111/src/handler.ts#L11-L12)**: User input is interpolated directly into a raw SQL query.
  - *Impact:* Allows SQL injection to expose or alter unauthorized records.
  - *Suggested fix:* Use parameterized placeholders instead of string interpolation.

### Analysis Coverage
- **Status:** Full supported input coverage (`immutable_compare`)
- **Files discovered / included / excluded:** 1 / 1 / 0
- *Limitation:* Inspecting the diff does not guarantee discovery of every defect, and zero reported findings does not prove the code is safe or correct.

---
*Advisory review only — automated output does not approve or block pull requests. Reviewed by [CodeReview Bot](https://github.com/theprashantdev/codereview-bot).*
<!-- codereview-bot:sha=1111111111111111111111111111111111111111:key=90b79d1eda6f8b04:job=job_a660b75c-036d-48c3-bb01-b5811fca2644 -->
```

## Reproducible Evaluation Suite

Version-controlled benchmark: `eval/fixtures/benchmark.json` (`benchmark v1.0.0`, 7 synthetic PR fixtures):
- `01-boundary-condition` — off-by-one loop boundary
- `02-missing-error-handling` — empty catch block swallowing errors
- `03-resource-management` — file handle leaked on exception path
- `04-unsafe-input-handling` — SQL string interpolation
- `05-transaction-consistency` — non-atomic balance transfer without transaction
- `06-incorrect-api-assumption` — unchecked `fetch` response before `res.json()`
- `07-clean-control` — clean pure helper expecting `0` findings

### Evaluation Modes

1. **Deterministic offline mode (`npm run eval`)** — default, zero credentials or network access:
   - Exercises diff parsing, `DiffIndex` construction, strict schema validation, evidence-link validation, coverage reporting, and target-matching scoring against deterministic fixture responses.
   - **Important:** Offline mode verifies application behavior only. It is **not** evidence of real LLM review accuracy.
2. **Optional live-provider mode (`npm run eval:live`)** — requires explicit authorization:
   ```bash
   ALLOW_LIVE_EVAL=true OPENROUTER_API_KEY=... OPENROUTER_MODEL=openai/gpt-4o-mini npm run eval:live
   ```
   - Calls the configured OpenRouter model against the same 7 fixtures and measures real model behavior. Live-provider results have **not** been executed in this repository's verification run.

### Measurement Methodology & Limitations

- A target finding counts as **matched** when an *evidence-validated* finding has the same `file`, same `category`, and an overlapping `[startLine, endLine]` range.
- Valid-reference findings that do not match an expected target count as **unsupported**.
- Findings pointing to invalid paths, unknown/unseen files, invalid line ranges, or lines outside visible diff hunks are rejected and counted under **invalidRefs**.
- Any accepted finding on `07-clean-control` counts as a **cleanFP** (clean-control false positive).
- **Limitations:** 7 small synthetic TypeScript diffs cannot represent real production monorepo complexity, cross-file semantic bugs, or statistical precision/recall across languages and repositories.

### Actual Offline Evaluation Output (`npm run eval`)

```text
CodeReview Bot — Reproducible Evaluation Runner
===============================================
Mode: offline-fixture (benchmark v1.0.0)
NOTE: Offline mode exercises application logic, diff parsing, evidence validation, and scoring with deterministic fixture responses. It is NOT evidence of real LLM accuracy.
-----------------------------------------------
[01-boundary-condition] matched=1 missed=0 unsupported=0 invalidRefs=0 cleanFP=0 coverage=full_supported_input (16ms)
[02-missing-error-handling] matched=1 missed=0 unsupported=0 invalidRefs=0 cleanFP=0 coverage=full_supported_input (1ms)
[03-resource-management] matched=1 missed=0 unsupported=0 invalidRefs=0 cleanFP=0 coverage=full_supported_input (1ms)
[04-unsafe-input-handling] matched=1 missed=0 unsupported=0 invalidRefs=0 cleanFP=0 coverage=full_supported_input (0ms)
[05-transaction-consistency] matched=1 missed=0 unsupported=0 invalidRefs=0 cleanFP=0 coverage=full_supported_input (1ms)
[06-incorrect-api-assumption] matched=1 missed=0 unsupported=0 invalidRefs=0 cleanFP=0 coverage=full_supported_input (0ms)
[07-clean-control] matched=0 missed=0 unsupported=0 invalidRefs=0 cleanFP=0 coverage=full_supported_input (1ms)
-----------------------------------------------
Totals: fixtures=7 matched=6 missed=0 unsupported=0 invalidRefs=0 cleanFP=0 fullCoverage=7 partialCoverage=0 durationMs=20
```

## Setup for Live GitHub App Usage

1. Create a GitHub App with webhook URL `https://<your-host>/webhook`, permissions **Pull requests** (Read & write) and **Contents** (Read), subscribed to **Pull request**, and generate a `.pem` private key.
2. Copy `.env.example` to `.env` and set required variables:
   - `GITHUB_APP_ID`
   - `GITHUB_PRIVATE_KEY` (literal `\n` escaped when stored on one line)
   - `GITHUB_WEBHOOK_SECRET`
   - `OPENROUTER_API_KEY`
   - `BOT_LOGIN` (required trusted bot identity, e.g. `my-app[bot]`)
3. Build and run:
   ```bash
   npm ci
   npm run build
   npm start
   ```

Endpoints: `GET /health` (liveness), `GET /ready` (store readiness and queue counts), `POST /webhook`.

Docker image (multi-stage, non-root `node` user; mount persistent storage at `/app/data`):
```bash
docker build -t codereview-bot .
docker run -p 3000:3000 --env-file .env codereview-bot
```
*(Docker build has not been executed in the current Android Termux verification environment.)*

## Supported Guarantees

- **Strict ingress validation:** Enforces `application/json`, `MAX_WEBHOOK_BODY_BYTES`, strict lowercase `sha256=<64-hex>` timing-safe HMAC, and Zod schemas for headers and supported `pull_request` payloads (`opened`, `synchronize`).
- **Durable single-node acceptance:** Atomic temp file (`0600`) + `fsync` + `rename` persistence before `202 Accepted`.
- **Atomic single-process deduplication:** Deduplicates both `X-GitHub-Delivery` and logical review identities (`installationId`, `owner`, `repo`, `pullNumber`, `headSha`, `baseSha`, `policyVersion`).
- **Trusted bot identity enforcement:** Reconciliation and pre-analysis duplicate checks require a configured `BOT_LOGIN` matching the review author. Matching marker + commit SHA alone never confirms authorship; missing `BOT_LOGIN` fails safely to `uncertain` (`BOT_IDENTITY_UNAVAILABLE`).
- **Ambiguous write isolation:** Pre-dispatch `postStatus: "dispatching"` intent is persisted before calling `createReview`. Timeouts, connection resets, `5xx` errors, or worker crashes transition to `uncertain` rather than blindly reposting. Negative complete or incomplete reconciliation lookups stay `uncertain`.
- **Advisory-only review policy:** Fixed `event: "COMMENT"` enforced in both `selectReviewEvent()` and `OctokitGitHubProvider.createPullRequestReview()`.
- **Revision-consistent diff retrieval:** Uses GitHub's immutable `compareCommitsWithBasehead` when `baseSha` is known (failing closed at the 300-file cap or `404`/`422`), with cross-page revision checks on the `listPullRequestFiles` fallback. Always pins `commit_id`.
- **Evidence-linked findings & safe URLs:** Every accepted finding maps to a validated repo-relative path and visible new-file line range within the exact analyzed diff hunks; URLs are generated exclusively by the application (LLM-supplied URLs/extra fields are rejected by `.strict()` Zod schema).
- **Truthful coverage reporting:** Differentiates discovered, included, excluded, missing-patch, binary, truncated files, rejected references, and incomplete reasons. Full input coverage never implies defect-free code.
- **Credential-safe structured logging:** Redacts registered secrets, sensitive keys, bearer tokens, API key prefixes, PEM blocks, and raw HTTP error internals.

## Known Limitations

- **No exactly-once external delivery guarantee:** External GitHub writes are non-transactional. Unconfirmed writes remain in `uncertain` until matched or manually resolved.
- **GitHub API limits:** `compareCommitsWithBasehead` caps at 300 files (failing closed as `analysis_unavailable`) and omits `patch` on binary or oversized diffs. Binary detection uses extension heuristics when `patch` is absent; non-binary files lacking patches are reported under `missingPatchFiles`.
- **Single-instance persistence:** `FileJobStore` is safe for a single Node process with persistent disk, not concurrent multi-replica horizontal scaling.
- **Probabilistic LLM behavior & external data flow:** Prompt-injection defenses are defense-in-depth, not absolute. Live mode transmits truncated diffs to OpenRouter.
- **Unverified live integrations:** Live GitHub App webhooks, OpenRouter calls, and live-provider evaluation (`npm run eval:live`) have not been executed in automated verification.
- **Transitive npm deprecation warnings:** `npm ci` reports deprecation warnings from transitive tooling (`eslint@9.39.5`, `inflight@1.0.6`, `rimraf@2.7.1`, `glob@7.2.3`, `@octokit/webhooks-types@7.6.1`); `npm audit` reports `0` vulnerabilities.

## Verification Evidence

Latest verified `main`-branch GitHub Actions run: [CI Run #52765794933](https://github.com/theprashantdev/codereview-bot/actions/runs/52765794933) (commit `19c0726`, December 30, 2026, Node `24` on `ubuntu-latest` — passed):

| Check | Result |
|---|---|
| `npm run typecheck` / `npm run lint` / `npm run build` | Passed |
| `npm test` | **12/12 test suites, 81/81 tests passed** |
| `npm run demo` | **12/12 offline scenarios passed** (`6` advisory `COMMENT` reviews posted) |
| `npm run eval` | **7/7 offline benchmark fixtures** (`matched=6 missed=0 unsupported=0 invalidRefs=0 cleanFP=0 fullCoverage=7 durationMs=4`) |
| `npm audit --omit=dev --audit-level=high` | `0` vulnerabilities |
| `docker build -t codereview-bot:ci .` | Passed |

The demo and evaluation outputs above were also reproduced locally on commit `19c0726` (Node `v24.24.0`; `eval durationMs=59`). GitHub Actions CI (`.github/workflows/ci.yml`) runs without proprietary credentials.

## License

MIT © [Prashant Kumar](https://github.com/theprashantdev)
