import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import request from 'supertest'
import { FileJobStore } from '../src/queue/store'
import { createApp } from '../src/server'
import { createLogger } from '../src/utils/logger'

const SECRET = 'webhook-integration-test-secret'
const SHA = 'abcdefabcdefabcdefabcdefabcdefabcdefabcd'
const BASE_SHA = '1234561234561234561234561234561234561234'

function sign(raw: string, secret = SECRET): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(Buffer.from(raw)).digest('hex')}`
}

function validPayload(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    action: 'opened',
    pull_request: {
      number: 42,
      state: 'open',
      head: { sha: SHA },
      base: { sha: BASE_SHA },
    },
    repository: { name: 'demo-repo', owner: { login: 'octocat' } },
    installation: { id: 100 },
    ...overrides,
  })
}

describe('webhook HTTP server', () => {
  let tmpDir: string
  let store: FileJobStore

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codereview-http-test-'))
    store = new FileJobStore({ filePath: path.join(tmpDir, 'jobs.json'), maxQueueDepth: 2 })
    await store.init()
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function buildServer(maxBodyBytes = 4096) {
    const onJobAccepted = jest.fn()
    const app = createApp({
      webhookSecret: SECRET,
      maxWebhookBodyBytes: maxBodyBytes,
      maxAttempts: 3,
      analysisPolicyVersion: 'v1',
      store,
      onJobAccepted,
      logger: createLogger({ silent: true }),
    })
    return { app, onJobAccepted }
  }

  it('responds to /health and /ready', async () => {
    const { app } = buildServer()
    const health = await request(app).get('/health')
    expect(health.status).toBe(200)
    expect(health.body.status).toBe('ok')

    const ready = await request(app).get('/ready')
    expect(ready.status).toBe(200)
    expect(ready.body.status).toBe('ready')
  })

  it('accepts a valid PR webhook durably and deduplicates by delivery ID and logical identity', async () => {
    const { app, onJobAccepted } = buildServer()
    const body = validPayload()

    const first = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(body))
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'deliv-http-1')
      .send(body)

    expect(first.status).toBe(202)
    expect(first.body.duplicate).toBe(false)
    expect(onJobAccepted).toHaveBeenCalledTimes(1)

    const sameDelivery = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(body))
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'deliv-http-1')
      .send(body)

    expect(sameDelivery.status).toBe(200)
    expect(sameDelivery.body.duplicate).toBe(true)
    expect(sameDelivery.body.duplicateReason).toBe('delivery_id')
    expect(sameDelivery.body.jobId).toBe(first.body.jobId)

    // Distinct X-GitHub-Delivery targeting the exact same logical revision must also deduplicate.
    const diffDeliverySameRevision = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(body))
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'deliv-http-2')
      .send(body)

    expect(diffDeliverySameRevision.status).toBe(200)
    expect(diffDeliverySameRevision.body.duplicate).toBe(true)
    expect(diffDeliverySameRevision.body.duplicateReason).toBe('logical_key')
    expect(diffDeliverySameRevision.body.jobId).toBe(first.body.jobId)
    expect(onJobAccepted).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid signature, unsupported media type, and oversized payloads', async () => {
    const { app } = buildServer(128)
    const body = validPayload()

    const wrongType = await request(app)
      .post('/webhook')
      .set('Content-Type', 'text/plain')
      .send(body)
    expect(wrongType.status).toBe(415)

    const tooLarge = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(body))
      .send(body)
    expect(tooLarge.status).toBe(413)

    const { app: normalApp } = buildServer(4096)
    const badSig = await request(normalApp)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(body, 'other-secret'))
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'deliv-bad-sig')
      .send(body)
    expect(badSig.status).toBe(401)
  })

  it('rejects malformed JSON and invalid payloads, ignores unsupported events/actions', async () => {
    const { app } = buildServer()

    const badJson = '{"action":"opened",'
    const rBadJson = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(badJson))
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'deliv-bad-json')
      .send(badJson)
    expect(rBadJson.status).toBe(400)

    const badSchema = validPayload({ installation: undefined })
    const rBadSchema = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(badSchema))
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'deliv-bad-schema')
      .send(badSchema)
    expect(rBadSchema.status).toBe(400)

    const ping = JSON.stringify({ zen: 'Keep it logically awesome.' })
    const rPing = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(ping))
      .set('X-GitHub-Event', 'ping')
      .set('X-GitHub-Delivery', 'deliv-ping')
      .send(ping)
    expect(rPing.status).toBe(200)
    expect(rPing.body.status).toBe('ignored')

    const labeled = JSON.stringify({ action: 'labeled' })
    const rLabeled = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(labeled))
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'deliv-labeled')
      .send(labeled)
    expect(rLabeled.status).toBe(200)
    expect(rLabeled.body.reason).toBe('unsupported_action')
  })

  it('returns 429 with Retry-After when queue is full with distinct logical PR jobs', async () => {
    const { app } = buildServer()

    for (const [id, prNum] of [
      ['q1', 42],
      ['q2', 43],
    ] as const) {
      const body = validPayload({
        pull_request: {
          number: prNum,
          state: 'open',
          head: { sha: SHA },
          base: { sha: BASE_SHA },
        },
      })
      const r = await request(app)
        .post('/webhook')
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', sign(body))
        .set('X-GitHub-Event', 'pull_request')
        .set('X-GitHub-Delivery', id)
        .send(body)
      expect(r.status).toBe(202)
    }

    const body3 = validPayload({
      pull_request: {
        number: 44,
        state: 'open',
        head: { sha: SHA },
        base: { sha: BASE_SHA },
      },
    })
    const r3 = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(body3))
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'q3')
      .send(body3)
    expect(r3.status).toBe(429)
    expect(r3.headers['retry-after']).toBeDefined()
  })

  it('returns JSON 404 for unknown routes', async () => {
    const { app } = buildServer()
    const res = await request(app).get('/unknown')
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('Not Found')
  })

  it('returns 503 on initial persistence failure and accepts redelivery without false duplicate', async () => {
    const { app, onJobAccepted } = buildServer()
    const body = validPayload()

    const origOpen = fs.promises.open
    let failCount = 1
    jest.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      if (failCount > 0) {
        failCount -= 1
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      }
      return origOpen.apply(fs.promises, args)
    })

    const failedAttempt = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(body))
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'deliv-http-fail-1')
      .send(body)

    expect(failedAttempt.status).toBe(503)
    expect(onJobAccepted).not.toHaveBeenCalled()

    // Redelivery with same delivery ID must be accepted (202), NOT falsely deduplicated (200).
    const retrySame = await request(app)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sign(body))
      .set('X-GitHub-Event', 'pull_request')
      .set('X-GitHub-Delivery', 'deliv-http-fail-1')
      .send(body)

    expect(retrySame.status).toBe(202)
    expect(retrySame.body.duplicate).toBe(false)
    expect(onJobAccepted).toHaveBeenCalledTimes(1)

    const reopened = new FileJobStore({ filePath: path.join(tmpDir, 'jobs.json') })
    await reopened.init()
    expect((await reopened.getByDeliveryId('deliv-http-fail-1'))?.jobId).toBe(retrySame.body.jobId)
  })
})
