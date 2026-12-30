import crypto from 'crypto'

const SHA256_SIGNATURE_REGEX = /^sha256=([0-9a-f]{64})$/

export function verifyWebhookSignature(
  payload: Buffer,
  signature: unknown,
  secret: string
): boolean {
  if (!Buffer.isBuffer(payload)) return false
  if (typeof signature !== 'string') return false
  if (typeof secret !== 'string' || secret.length === 0) return false

  const match = SHA256_SIGNATURE_REGEX.exec(signature)
  if (!match) return false

  const expectedDigest = crypto.createHmac('sha256', secret).update(payload).digest()
  const providedDigest = Buffer.from(match[1], 'hex')

  if (expectedDigest.length !== providedDigest.length) {
    return false
  }

  return crypto.timingSafeEqual(expectedDigest, providedDigest)
}
