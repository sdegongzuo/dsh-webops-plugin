import { connect, type Socket } from 'node:net'

export const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost']

export function isLoopbackHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/gu, '').toLowerCase()
  return name === '127.0.0.1' || name === 'localhost' || name === '::1'
}

export function loopbackCandidates(preferred: string): readonly string[] {
  if (!isLoopbackHost(preferred)) return [preferred]
  const head = preferred.replace(/^\[|\]$/gu, '').toLowerCase()
  return [head, ...LOOPBACK_HOSTS.filter(host => host !== head)]
}

export function withHost(url: string, host: string): string {
  const parsed = new URL(url)
  parsed.hostname = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const text = parsed.toString()
  return url.endsWith('/') ? text : text.replace(/\/+$/u, '')
}

export interface LoopbackSocket {
  readonly socket: Socket
  readonly host: string
}

export interface LoopbackConnectOptions {
  readonly hosts?: readonly string[]
  readonly timeoutMs: number
}

export async function connectLoopback(
  port: number,
  options: LoopbackConnectOptions,
): Promise<LoopbackSocket> {
  const hosts = options.hosts ?? LOOPBACK_HOSTS
  const deadline = Date.now() + options.timeoutMs
  let lastError: unknown = new Error(`no loopback host to try for port ${String(port)}`)

  for (const host of hosts) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    const socket = connect({ host, port })
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { reject(new Error(`connect timeout after ${String(remaining)}ms`)) }, remaining)
        socket.once('connect', () => { clearTimeout(timer); resolve() })
        socket.once('error', (error: Error) => { clearTimeout(timer); reject(error) })
      })
      return { socket, host }
    } catch (error: unknown) {
      lastError = error
      socket.destroy()
    }
  }
  throw lastError
}
