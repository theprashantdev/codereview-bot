export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogEntry {
  timestamp: string
  level: LogLevel
  message: string
  context?: Record<string, unknown>
}

export interface Logger {
  debug(message: string, context?: Record<string, unknown>): void
  info(message: string, context?: Record<string, unknown>): void
  warn(message: string, context?: Record<string, unknown>): void
  error(message: string, context?: Record<string, unknown>): void
  registerSecret(secret: string | undefined): void
}

const SENSITIVE_KEY_PATTERN =
  /^(authorization|proxy-authorization|api[-_]?key|key|secret|token|access[-_]?token|private[-_]?key|password|cookie|set-cookie|signature|x-hub-signature(-256)?|webhook[-_]?secret|openrouter[-_]?api[-_]?key|github[-_]?private[-_]?key|github[-_]?webhook[-_]?secret)$/i

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/g,
  /\bsha256=[a-fA-F0-9]{16,}/g,
]

const MAX_STRING_LENGTH = 500
const MAX_DEPTH = 4
const MAX_ARRAY_ITEMS = 20
const MAX_OBJECT_KEYS = 30

export function redactString(input: string, secrets: ReadonlySet<string>): string {
  let out = input
  for (const secret of secrets) {
    if (secret.length >= 6 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, (match) => {
      if (/^Bearer\s+/i.test(match)) return 'Bearer [REDACTED]'
      if (/^sha256=/i.test(match)) return 'sha256=[REDACTED]'
      return '[REDACTED]'
    })
  }
  if (out.length > MAX_STRING_LENGTH) {
    return `${out.slice(0, MAX_STRING_LENGTH)}...[truncated]`
  }
  return out
}

export function sanitizeLogValue(
  value: unknown,
  secrets: ReadonlySet<string>,
  depth = 0,
  seen: WeakSet<object> = new WeakSet()
): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') return redactString(value, secrets)
  if (typeof value === 'bigint') return value.toString()

  if (typeof value !== 'object') {
    return redactString(String(value), secrets)
  }

  if (seen.has(value)) return '[Circular]'
  if (depth >= MAX_DEPTH) return '[MaxDepth]'
  seen.add(value)

  if (value instanceof Error) {
    const errObj = value as Error & { code?: unknown; status?: unknown; statusCode?: unknown }
    const sanitizedError: Record<string, unknown> = {
      name: errObj.name,
      message: redactString(errObj.message, secrets),
    }
    if (typeof errObj.code === 'string' || typeof errObj.code === 'number') {
      sanitizedError.code = errObj.code
    }
    if (typeof errObj.status === 'number') {
      sanitizedError.status = errObj.status
    } else if (typeof errObj.statusCode === 'number') {
      sanitizedError.statusCode = errObj.statusCode
    }
    return sanitizedError
  }

  if (Array.isArray(value)) {
    const slice = value.slice(0, MAX_ARRAY_ITEMS).map((item) =>
      sanitizeLogValue(item, secrets, depth + 1, seen)
    )
    if (value.length > MAX_ARRAY_ITEMS) {
      slice.push(`[+${value.length - MAX_ARRAY_ITEMS} more]`)
    }
    return slice
  }

  const out: Record<string, unknown> = {}
  const entries = Object.entries(value as Record<string, unknown>)
  for (const [key, entryVal] of entries.slice(0, MAX_OBJECT_KEYS)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = '[REDACTED]'
      continue
    }
    out[key] = sanitizeLogValue(entryVal, secrets, depth + 1, seen)
  }
  if (entries.length > MAX_OBJECT_KEYS) {
    out._truncatedKeys = entries.length - MAX_OBJECT_KEYS
  }
  return out
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

export function createLogger(options: {
  level?: LogLevel
  secrets?: string[]
  sink?: (entry: LogEntry) => void
  silent?: boolean
} = {}): Logger {
  const minLevel = options.level ?? 'info'
  const secrets = new Set<string>()
  for (const secret of options.secrets ?? []) {
    if (typeof secret === 'string' && secret.length >= 6) {
      secrets.add(secret)
    }
  }

  const sink =
    options.sink ??
    ((entry: LogEntry) => {
      const line = JSON.stringify(entry)
      if (entry.level === 'error') console.error(line)
      else if (entry.level === 'warn') console.warn(line)
      else console.log(line)
    })

  function log(level: LogLevel, message: string, context?: Record<string, unknown>): void {
    if (options.silent) return
    if (LEVEL_RANK[level] < LEVEL_RANK[minLevel]) return

    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      message: redactString(message, secrets),
    }

    if (context && Object.keys(context).length > 0) {
      entry.context = sanitizeLogValue(context, secrets) as Record<string, unknown>
    }

    sink(entry)
  }

  return {
    debug: (message, context) => log('debug', message, context),
    info: (message, context) => log('info', message, context),
    warn: (message, context) => log('warn', message, context),
    error: (message, context) => log('error', message, context),
    registerSecret: (secret) => {
      if (typeof secret === 'string' && secret.length >= 6) {
        secrets.add(secret)
      }
    },
  }
}

export const defaultLogger = createLogger({
  level: (process.env.LOG_LEVEL as LogLevel) || 'info',
})
