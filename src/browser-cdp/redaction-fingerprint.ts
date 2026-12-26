import { createHmac, randomBytes } from 'node:crypto'

export const REDACTION_FINGERPRINT_HEX_LEN = 6

const FINGERPRINT_TAG_RE = /\[REDACTED#[0-9a-f]{6}\]/g

export interface RedactionFingerprintSalt {
  /** 返回固定长度占位符 `[REDACTED#xxxxxx]`；仅用会话内存随机盐 HMAC-SHA256，不泄露原值或长度。 */
  tag(secret: string): string
}

export function createRedactionFingerprintSalt(): RedactionFingerprintSalt {
  const salt = randomBytes(32)
  return {
    tag(secret: string): string {
      const hex = createHmac('sha256', salt).update(secret, 'utf8').digest('hex').slice(0, REDACTION_FINGERPRINT_HEX_LEN)
      return `[REDACTED#${hex}]`
    },
  }
}

export function formatRedactedValue(secret: string, salt?: RedactionFingerprintSalt): string {
  return salt === undefined ? '[REDACTED]' : salt.tag(secret)
}

export function stripRedactionFingerprints(text: string): string {
  if (!text.includes('[REDACTED#')) return text
  return text.replace(FINGERPRINT_TAG_RE, '[REDACTED]')
}

export function stripHeaderFingerprints(
  headers: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (headers === undefined) return undefined
  let changed = false
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const stripped = stripRedactionFingerprints(value)
    if (stripped !== value) changed = true
    out[key] = stripped
  }
  return changed ? out : headers
}
