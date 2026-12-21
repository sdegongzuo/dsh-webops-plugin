import { BrowserError } from '../browser/types.ts'

export const BROWSER_MAX_URL_LENGTH = 2048

const INTERNAL_TARGETS = new Set(['about:blank'])

export function validateTargetUrl(input: string): string {
  const trimmed = input.trim()
  if (trimmed.length === 0) {
    throw new BrowserError('target URL must be a non-empty string', 'BROWSER_URL_BLOCKED')
  }
  if (INTERNAL_TARGETS.has(trimmed)) return trimmed
  if (trimmed.length > BROWSER_MAX_URL_LENGTH) {
    throw new BrowserError(
      `target URL exceeds the maximum length of ${BROWSER_MAX_URL_LENGTH}`,
      'BROWSER_URL_BLOCKED',
    )
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch (error: unknown) {
    throw new BrowserError(`invalid target URL: ${trimmed}`, 'BROWSER_URL_BLOCKED', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BrowserError(
      `unsupported URL scheme "${url.protocol}" (only http and https are allowed)`,
      'BROWSER_URL_BLOCKED',
    )
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new BrowserError('credentials in URLs are not allowed', 'BROWSER_URL_BLOCKED')
  }
  return url.toString()
}

export function validateEndpoint(input: string): string {
  let url: URL
  try {
    url = new URL(input)
  } catch (error: unknown) {
    throw new Error(`browser-cdp: endpoint must be a valid URL, got "${input}"`, { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`browser-cdp: endpoint must use http or https, got "${url.protocol}"`)
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error(`browser-cdp: endpoint must be a loopback address, got "${url.hostname}"`)
  }
  return input.replace(/\/+$/u, '')
}
