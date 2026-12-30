import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { QueueFullError } from './errors'
import type { JobStore } from './queue/store'
import { defaultLogger, type Logger } from './utils/logger'
import { verifyWebhookSignature } from './utils/hmac'
import {
  ActionEnvelopeSchema,
  DeliveryIdSchema,
  EventNameSchema,
  extractSingleHeader,
  isSupportedPrAction,
  PullRequestWebhookSchema,
} from './webhook/schema'

export interface ServerDependencies {
  webhookSecret: string
  maxWebhookBodyBytes: number
  maxAttempts: number
  analysisPolicyVersion?: string
  store: JobStore
  onJobAccepted?: () => void
  logger?: Logger
  now?: () => number
}

function isJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false
  const mime = contentType.split(';')[0]?.trim().toLowerCase()
  return mime === 'application/json'
}

export function createApp(deps: ServerDependencies): Express {
  const logger = deps.logger ?? defaultLogger
  const app = express()

  app.disable('x-powered-by')

  app.use(
    '/webhook',
    (req: Request, res: Response, next: NextFunction) => {
      if (!isJsonContentType(req.headers['content-type'])) {
        res.status(415).json({ error: 'Unsupported Media Type: expected application/json' })
        return
      }
      next()
    },
    express.raw({
      type: 'application/json',
      limit: deps.maxWebhookBodyBytes,
    })
  )

  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      service: 'codereview-bot',
    })
  })

  app.get('/ready', async (_req: Request, res: Response) => {
    try {
      const stats = await deps.store.getStats()
      res.json({
        status: 'ready',
        queue: stats,
      })
    } catch (err) {
      logger.error('Readiness check failed', { error: err })
      res.status(503).json({
        status: 'not_ready',
      })
    }
  })

  app.post('/webhook', async (req: Request, res: Response) => {
    if (!deps.webhookSecret) {
      logger.error('Webhook secret is not configured')
      res.status(500).json({ error: 'Server misconfiguration' })
      return
    }

    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: 'Request body must be raw JSON bytes' })
      return
    }

    const signature = extractSingleHeader(req.headers['x-hub-signature-256'])
    if (!verifyWebhookSignature(req.body, signature, deps.webhookSecret)) {
      logger.warn('Rejected webhook with invalid or missing signature')
      res.status(401).json({ error: 'Invalid webhook signature' })
      return
    }

    const rawEvent = extractSingleHeader(req.headers['x-github-event'])
    const eventParsed = EventNameSchema.safeParse(rawEvent)
    if (!eventParsed.success) {
      res.status(400).json({ error: 'Missing or invalid X-GitHub-Event header' })
      return
    }
    const event = eventParsed.data

    const rawDeliveryId = extractSingleHeader(req.headers['x-github-delivery'])
    const deliveryParsed = DeliveryIdSchema.safeParse(rawDeliveryId)
    if (!deliveryParsed.success) {
      res.status(400).json({ error: 'Missing or invalid X-GitHub-Delivery header' })
      return
    }
    const deliveryId = deliveryParsed.data

    if (event !== 'pull_request') {
      logger.debug('Ignored unsupported webhook event', { event, deliveryId })
      res.status(200).json({ status: 'ignored', reason: 'unsupported_event', event })
      return
    }

    let rawPayload: unknown
    try {
      rawPayload = JSON.parse(req.body.toString('utf8'))
    } catch {
      logger.warn('Rejected malformed JSON webhook payload', { deliveryId })
      res.status(400).json({ error: 'Malformed JSON payload' })
      return
    }

    const actionParsed = ActionEnvelopeSchema.safeParse(rawPayload)
    if (!actionParsed.success) {
      logger.warn('Rejected pull_request payload missing valid action', { deliveryId })
      res.status(400).json({ error: 'Invalid webhook payload: missing valid action' })
      return
    }

    if (!isSupportedPrAction(actionParsed.data.action)) {
      logger.debug('Ignored unsupported pull_request action', {
        deliveryId,
        action: actionParsed.data.action,
      })
      res.status(200).json({
        status: 'ignored',
        reason: 'unsupported_action',
        action: actionParsed.data.action,
      })
      return
    }

    const payloadParsed = PullRequestWebhookSchema.safeParse(rawPayload)
    if (!payloadParsed.success) {
      const fields = payloadParsed.error.issues
        .slice(0, 5)
        .map((issue) => issue.path.join('.') || 'payload')
      logger.warn('Rejected invalid pull_request webhook payload', {
        deliveryId,
        invalidFields: fields,
      })
      res.status(400).json({
        error: 'Invalid pull_request payload schema',
        fields,
      })
      return
    }

    const payload = payloadParsed.data

    try {
      const enqueued = await deps.store.enqueue(
        {
          deliveryId,
          owner: payload.repository.owner.login,
          repo: payload.repository.name,
          pullNumber: payload.pull_request.number,
          expectedHeadSha: payload.pull_request.head.sha,
          baseSha: payload.pull_request.base?.sha,
          installationId: payload.installation.id,
          action: payload.action,
          policyVersion: deps.analysisPolicyVersion,
          maxAttempts: deps.maxAttempts,
        },
        deps.now?.()
      )

      if (!enqueued.created) {
        logger.info('Deduplicated duplicate webhook delivery', {
          deliveryId,
          duplicateReason: enqueued.duplicateReason,
          logicalHash: enqueued.job.logicalHash,
          jobId: enqueued.job.jobId,
          status: enqueued.job.status,
        })
        res.status(200).json({
          status: 'duplicate',
          duplicate: true,
          duplicateReason: enqueued.duplicateReason,
          deliveryId,
          logicalHash: enqueued.job.logicalHash,
          jobId: enqueued.job.jobId,
          jobStatus: enqueued.job.status,
        })
        return
      }

      logger.info('Durably accepted pull_request webhook', {
        deliveryId,
        jobId: enqueued.job.jobId,
        repo: `${payload.repository.owner.login}/${payload.repository.name}`,
        pullNumber: payload.pull_request.number,
        headSha: payload.pull_request.head.sha.slice(0, 7),
        action: payload.action,
      })

      deps.onJobAccepted?.()

      res.status(202).json({
        status: 'accepted',
        duplicate: false,
        deliveryId,
        jobId: enqueued.job.jobId,
      })
    } catch (err) {
      if (err instanceof QueueFullError) {
        logger.warn('Rejected webhook because review queue is full', { deliveryId })
        res.setHeader('Retry-After', String(Math.ceil((err.retryAfterMs ?? 5000) / 1000)))
        res.status(429).json({ error: 'Review queue is temporarily full' })
        return
      }
      logger.error('Failed to durably persist webhook event', { deliveryId, error: err })
      res.status(503).json({ error: 'Failed to persist webhook event; please retry' })
    }
  })

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not Found' })
  })

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const httpErr = err as { type?: string; status?: number }
    if (httpErr?.type === 'entity.too.large' || httpErr?.status === 413) {
      logger.warn('Rejected oversized webhook request')
      res.status(413).json({ error: 'Payload too large' })
      return
    }
    if (httpErr?.type === 'entity.parse.failed') {
      logger.warn('Rejected malformed request body')
      res.status(400).json({ error: 'Malformed request body' })
      return
    }
    logger.error('Unhandled HTTP server error', { error: err })
    res.status(500).json({ error: 'Internal Server Error' })
  })

  return app
}
