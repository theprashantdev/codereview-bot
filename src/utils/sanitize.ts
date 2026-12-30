import crypto from 'crypto'

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_EXCEPT_NEWLINE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g
// eslint-disable-next-line no-control-regex
const ALL_CONTROL_CHARS = /[\u0000-\u001F\u007F]/g
const MENTION_PATTERN = /(^|[^\w/])@([A-Za-z0-9][A-Za-z0-9-/]{0,38})/g

export function stripControlChars(value: string, allowNewlines = false): string {
  return value.replace(allowNewlines ? CONTROL_CHARS_EXCEPT_NEWLINE : ALL_CONTROL_CHARS, '')
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function neutralizeMentions(value: string): string {
  return value.replace(MENTION_PATTERN, '$1@\u200b$2')
}

export function sanitizeFilename(filename: string): string {
  const cleaned = stripControlChars(filename.replace(/\r?\n/g, ' '), false)
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.slice(0, 300) || '(unnamed-file)'
}

export function sanitizeSingleLineMarkdown(value: string, maxLength = 500): string {
  const cleaned = stripControlChars(value.replace(/\r?\n/g, ' '), false)
    .replace(/\s+/g, ' ')
    .trim()
  const safe = neutralizeMentions(escapeHtml(cleaned))
  return safe.length > maxLength ? `${safe.slice(0, maxLength)}...` : safe
}

export function sanitizeBlockquoteMarkdown(value: string, maxLength = 1500): string {
  const cleaned = stripControlChars(value.replace(/\r\n/g, '\n').replace(/\r/g, '\n'), true).trim()
  const truncated = cleaned.length > maxLength ? `${cleaned.slice(0, maxLength)}...` : cleaned
  const safe = neutralizeMentions(escapeHtml(truncated))
  return safe.replace(/\n/g, '\n> ')
}

export function wrapUntrustedDiff(
  diff: string,
  nonce: string = crypto.randomBytes(8).toString('hex')
): { content: string; beginMarker: string; endMarker: string } {
  const safeNonce = nonce.replace(/[^a-zA-Z0-9]/g, '') || 'boundary'
  const beginMarker = `<<<UNTRUSTED_PR_DIFF_${safeNonce}_BEGIN>>>`
  const endMarker = `<<<UNTRUSTED_PR_DIFF_${safeNonce}_END>>>`

  const neutralized = stripControlChars(diff, true)
    .replaceAll(beginMarker, '[MARKER_REMOVED]')
    .replaceAll(endMarker, '[MARKER_REMOVED]')
    .replace(/<<<UNTRUSTED_PR_DIFF_[A-Za-z0-9]*_(BEGIN|END)>>>/g, '[MARKER_REMOVED]')

  return {
    content: `${beginMarker}\n${neutralized}\n${endMarker}`,
    beginMarker,
    endMarker,
  }
}
