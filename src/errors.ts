export type ErrorCode =
  | 'TRANSIENT_UPSTREAM'
  | 'RATE_LIMITED'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'BAD_REQUEST'
  | 'UNPROCESSABLE'
  | 'INVALID_AI_RESPONSE'
  | 'CONFIGURATION_ERROR'
  | 'QUEUE_FULL'
  | 'PERSISTENCE_ERROR'
  | 'POST_OUTCOME_UNCERTAIN'
  | 'REVISION_CHANGED'
  | 'REVISION_UNAVAILABLE'
  | 'REVISION_COVERAGE_LIMIT'
  | 'REVIEW_LOOKUP_INCOMPLETE'
  | 'BOT_IDENTITY_UNAVAILABLE'
  | 'LEASE_EXPIRED'
  | 'INTERNAL_ERROR'

export class AppError extends Error {
  readonly code: ErrorCode
  readonly retryable: boolean
  readonly statusCode?: number
  readonly retryAfterMs?: number

  constructor(
    message: string,
    options: {
      code: ErrorCode
      retryable: boolean
      statusCode?: number
      retryAfterMs?: number
      cause?: unknown
    }
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = new.target.name
    this.code = options.code
    this.retryable = options.retryable
    this.statusCode = options.statusCode
    this.retryAfterMs = options.retryAfterMs
  }
}

export class TransientError extends AppError {
  constructor(
    message: string,
    options: {
      code?: ErrorCode
      statusCode?: number
      retryAfterMs?: number
      cause?: unknown
    } = {}
  ) {
    super(message, {
      code: options.code ?? 'TRANSIENT_UPSTREAM',
      retryable: true,
      statusCode: options.statusCode,
      retryAfterMs: options.retryAfterMs,
      cause: options.cause,
    })
  }
}

export class PermanentError extends AppError {
  constructor(
    message: string,
    options: {
      code?: ErrorCode
      statusCode?: number
      cause?: unknown
    } = {}
  ) {
    super(message, {
      code: options.code ?? 'INTERNAL_ERROR',
      retryable: false,
      statusCode: options.statusCode,
      cause: options.cause,
    })
  }
}

export class MalformedAnalysisError extends PermanentError {
  constructor(message: string, cause?: unknown) {
    super(message, {
      code: 'INVALID_AI_RESPONSE',
      statusCode: 502,
      cause,
    })
  }
}

export class ConfigurationError extends PermanentError {
  constructor(message: string, cause?: unknown) {
    super(message, {
      code: 'CONFIGURATION_ERROR',
      statusCode: 500,
      cause,
    })
  }
}

export class QueueFullError extends AppError {
  constructor(message: string) {
    super(message, {
      code: 'QUEUE_FULL',
      retryable: true,
      statusCode: 429,
      retryAfterMs: 5000,
    })
  }
}

type HeaderMap = Record<string, string | string[] | number | undefined>

function getHeader(headers: HeaderMap | undefined, target: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined
  const lowerTarget = target.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lowerTarget || value === undefined) continue
    if (Array.isArray(value)) return value[0]
    return String(value)
  }
  return undefined
}

export function parseRetryAfterMs(
  headers: HeaderMap | undefined,
  nowMs: number = Date.now(),
  maxRetryAfterMs: number = 60_000
): number | undefined {
  const retryAfter = getHeader(headers, 'retry-after')
  if (retryAfter !== undefined) {
    const trimmed = retryAfter.trim()
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const ms = Math.ceil(Number(trimmed) * 1000)
      if (Number.isFinite(ms) && ms >= 0) {
        return Math.min(ms, maxRetryAfterMs)
      }
    }
    const parsedDate = Date.parse(trimmed)
    if (!Number.isNaN(parsedDate)) {
      return Math.min(Math.max(0, parsedDate - nowMs), maxRetryAfterMs)
    }
  }

  const remaining = getHeader(headers, 'x-ratelimit-remaining')
  const reset = getHeader(headers, 'x-ratelimit-reset')
  if (remaining === '0' && reset !== undefined && /^\d+$/.test(reset.trim())) {
    const resetMs = Number(reset.trim()) * 1000
    if (Number.isFinite(resetMs)) {
      return Math.min(Math.max(0, resetMs - nowMs), maxRetryAfterMs)
    }
  }

  return undefined
}

interface HttpLikeError {
  name?: unknown
  code?: unknown
  status?: unknown
  statusCode?: unknown
  message?: unknown
  response?: {
    status?: unknown
    headers?: HeaderMap
  }
}

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNABORTED',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

const RATE_LIMIT_MESSAGE_PATTERN = /rate limit|secondary rate limit|abuse detection|too many requests/i

export function classifyProviderError(
  err: unknown,
  provider: 'github' | 'openrouter',
  options: { nowMs?: number; maxRetryAfterMs?: number } = {}
): AppError {
  if (err instanceof AppError) {
    return err
  }

  const nowMs = options.nowMs ?? Date.now()
  const maxRetryAfterMs = options.maxRetryAfterMs ?? 60_000
  const label = provider === 'github' ? 'GitHub API' : 'OpenRouter API'

  const candidate = (err && typeof err === 'object' ? err : {}) as HttpLikeError
  const name = typeof candidate.name === 'string' ? candidate.name : ''
  const code = typeof candidate.code === 'string' ? candidate.code : ''
  const rawMessage =
    typeof candidate.message === 'string'
      ? candidate.message
      : err instanceof Error
        ? err.message
        : 'Unknown provider error'

  const statusCandidate = candidate.response?.status ?? candidate.status ?? candidate.statusCode
  const status = typeof statusCandidate === 'number' ? statusCandidate : undefined
  const headers = candidate.response?.headers

  if (code === 'ERR_CANCELED' || name === 'AbortError') {
    return new TransientError(`${label} request aborted or timed out`, {
      code: 'TIMEOUT',
      cause: err,
    })
  }

  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timeout/i.test(rawMessage)) {
    return new TransientError(`${label} timeout`, {
      code: 'TIMEOUT',
      cause: err,
    })
  }

  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(headers, nowMs, maxRetryAfterMs)
    return new TransientError(`${label} rate limited (HTTP 429)`, {
      code: 'RATE_LIMITED',
      statusCode: 429,
      retryAfterMs,
      cause: err,
    })
  }

  if (status === 403) {
    const retryAfterMs = parseRetryAfterMs(headers, nowMs, maxRetryAfterMs)
    const remaining = getHeader(headers, 'x-ratelimit-remaining')
    const isRateLimited =
      retryAfterMs !== undefined ||
      remaining === '0' ||
      RATE_LIMIT_MESSAGE_PATTERN.test(rawMessage)

    if (isRateLimited) {
      return new TransientError(`${label} rate limited (HTTP 403)`, {
        code: 'RATE_LIMITED',
        statusCode: 403,
        retryAfterMs,
        cause: err,
      })
    }

    return new PermanentError(`${label} forbidden (HTTP 403)`, {
      code: 'FORBIDDEN',
      statusCode: 403,
      cause: err,
    })
  }

  if (status === 401) {
    return new PermanentError(
      provider === 'openrouter' ? 'Invalid OPENROUTER_API_KEY' : 'GitHub API authentication failed',
      {
        code: 'UNAUTHORIZED',
        statusCode: 401,
        cause: err,
      }
    )
  }

  if (status === 404) {
    return new PermanentError(`${label} resource not found (HTTP 404)`, {
      code: 'NOT_FOUND',
      statusCode: 404,
      cause: err,
    })
  }

  if (status === 422) {
    return new PermanentError(`${label} rejected request (HTTP 422)`, {
      code: 'UNPROCESSABLE',
      statusCode: 422,
      cause: err,
    })
  }

  if (status !== undefined && status >= 400 && status < 500) {
    return new PermanentError(`${label} client error (HTTP ${status})`, {
      code: 'BAD_REQUEST',
      statusCode: status,
      cause: err,
    })
  }

  if (status !== undefined && status >= 500 && status <= 599) {
    const retryAfterMs = parseRetryAfterMs(headers, nowMs, maxRetryAfterMs)
    return new TransientError(`${label} server error (HTTP ${status})`, {
      code: 'TRANSIENT_UPSTREAM',
      statusCode: status,
      retryAfterMs,
      cause: err,
    })
  }

  if (TRANSIENT_NETWORK_CODES.has(code)) {
    return new TransientError(`${label} network error (${code})`, {
      code: 'NETWORK_ERROR',
      cause: err,
    })
  }

  return new PermanentError(`${label} unexpected error`, {
    code: 'INTERNAL_ERROR',
    cause: err,
  })
}

export function isDefinitiveNonWriteError(err: unknown): boolean {
  if (!(err instanceof AppError)) return false
  if (err.retryable) return false
  return (
    err.code === 'BAD_REQUEST' ||
    err.code === 'UNAUTHORIZED' ||
    err.code === 'FORBIDDEN' ||
    err.code === 'NOT_FOUND' ||
    err.code === 'UNPROCESSABLE'
  )
}

export function computeBackoffMs(
  attempt: number,
  options: {
    baseBackoffMs: number
    maxBackoffMs: number
    maxRetryAfterMs?: number
    retryAfterMs?: number
    random?: () => number
  }
): number {
  const safeAttempt = Math.max(1, attempt)
  const exp = Math.min(options.maxBackoffMs, options.baseBackoffMs * 2 ** (safeAttempt - 1))
  const rng = options.random ?? Math.random
  const jitter = Math.max(0, Math.min(1, rng()))
  const backoff = Math.floor(exp / 2 + jitter * (exp / 2))

  if (options.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs)) {
    const cap = options.maxRetryAfterMs ?? options.maxBackoffMs
    return Math.min(cap, Math.max(backoff, Math.max(0, options.retryAfterMs)))
  }

  return backoff
}
