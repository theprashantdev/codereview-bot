import { createLogger, type LogEntry } from '../src/utils/logger'

describe('logger secret redaction', () => {
  it('redacts sensitive keys, bearer tokens, known prefixes, PEM blocks, and registered secrets', () => {
    const entries: LogEntry[] = []
    const logger = createLogger({
      level: 'debug',
      secrets: ['my-custom-runtime-secret'],
      sink: (entry) => entries.push(entry),
    })

    logger.error('Request failed with Bearer abcdef123456 and my-custom-runtime-secret', {
      authorization: 'Bearer should-be-gone',
      apiKey: 'sk-1234567890abcdef',
      nested: {
        token: 'ghp_1234567890abcdef',
        note: 'pem -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
        sig: 'sha256=0123456789abcdef0123456789abcdef',
      },
      err: Object.assign(new Error('failed for sk-9999999999abcdef'), {
        code: 'ECONNRESET',
        config: { headers: { Authorization: 'Bearer secret-header' } },
      }),
    })

    const json = JSON.stringify(entries[0])
    expect(json).not.toContain('abcdef123456')
    expect(json).not.toContain('my-custom-runtime-secret')
    expect(json).not.toContain('should-be-gone')
    expect(json).not.toContain('sk-1234567890abcdef')
    expect(json).not.toContain('ghp_1234567890abcdef')
    expect(json).not.toContain('BEGIN RSA PRIVATE KEY')
    expect(json).not.toContain('0123456789abcdef0123456789abcdef')
    expect(json).not.toContain('sk-9999999999abcdef')
    expect(json).not.toContain('secret-header')
    expect(json).toContain('[REDACTED]')
  })

  it('truncates excessively long strings and handles circular references', () => {
    const entries: LogEntry[] = []
    const logger = createLogger({ sink: (entry) => entries.push(entry) })
    const circular: Record<string, unknown> = { long: 'x'.repeat(1200) }
    circular.self = circular

    logger.info('circular test', circular)

    const ctx = entries[0].context as Record<string, unknown>
    expect(String(ctx.long)).toContain('...[truncated]')
    expect(ctx.self).toBe('[Circular]')
  })
})
