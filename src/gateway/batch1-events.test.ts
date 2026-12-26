import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { BrowserRuntime } from '../browser/index.ts'
import { BrowserError } from '../browser/types.ts'
import {
  dispatchGatewayAnnotationBatch,
  setGatewayWindowChannel,
  type GatewayChallengeState,
} from '../browser-electron/gateway-channel.ts'
import { GatewayClient } from './client.ts'
import { discoveryFilePath, readDiscoveryFile, type InstanceIdentity } from './discovery.ts'
import { buildAnnotationSubmittedData, extractChallengeSignal } from './event-projector.ts'
import { GatewayServer } from './server.ts'
import type { GatewayArtifactRef, GatewayEdgeEvent } from './types.ts'

const cleanupDirs: string[] = []
afterEach(() => {
  setGatewayWindowChannel(undefined)
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'webops-batch1-'))
  cleanupDirs.push(dir)
  return dir
}

function makeDefinition(name: string, execute?: (args: Record<string, unknown>, exec: unknown) => unknown): ToolDefinition {
  return {
    name,
    description: `tool ${name}`,
    parameters: { type: 'object' },
    execute: execute ?? (async () => ({ tool: name })),
    output: { render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value ?? null) }] },
  } as unknown as ToolDefinition
}

class FakeBrowser {
  readonly owned = new Map<string, string>()
  readonly controlListeners = new Set<(event: { providerId: string; targetId: string; holder: 'agent' | 'human'; url?: string; title?: string; epoch?: number }) => void>()
  releaseCallerDetailed(caller: { ownerId?: string }): { released: string[]; pending: never[]; failed: never[] } {
    const released: string[] = []
    for (const [targetId, ownerId] of [...this.owned]) {
      if (ownerId !== caller.ownerId) continue
      this.owned.delete(targetId)
      released.push(targetId)
    }
    return { released, pending: [], failed: [] }
  }
  ownershipSnapshot(): { providerId: string; targetId: string; ownerId: string; state: string }[] {
    return [...this.owned].map(([targetId, ownerId]) => ({ providerId: 'fake', targetId, ownerId, state: 'held' }))
  }
  onControlChanged(listener: (event: { providerId: string; targetId: string; holder: 'agent' | 'human'; url?: string; title?: string; epoch?: number }) => void): () => void {
    this.controlListeners.add(listener)
    return () => { this.controlListeners.delete(listener) }
  }
  fireControl(event: { targetId: string; holder: 'agent' | 'human' }): void {
    for (const listener of [...this.controlListeners]) listener({ providerId: 'fake', ...event })
  }
}

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

describe('batch1: annotation.submitted triplet & challenge=blocking linkage', () => {
  it('buildAnnotationSubmittedData persists masked image artifact, redacts text, and drops inline base64', () => {
    const saved: GatewayArtifactRef[] = []
    const payload = buildAnnotationSubmittedData(
      {
        id: 'batch-1',
        tabId: 't7',
        url: 'https://a.test/page?token=secret123',
        title: 'Demo',
        createdAt: 12345,
        items: [
          {
            id: 'ann-1',
            comment: '检查按钮 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.foo',
            url: 'https://a.test/page?api_key=abc999',
            target: { kind: 'element', selector: '#pay', tag: 'button', text: '提交', box: { x: 1, y: 2, width: 40, height: 20 } },
            ax: '- button "提交" token=secretTail',
            frame: { tabId: 't7', documentId: 'doc-1', url: 'https://a.test/page?secret=1', scrollX: 0, scrollY: 10, dpr: 2 },
            image: { data: TINY_PNG_BASE64, mediaType: 'image/png', width: 1, height: 1 },
            evidenceStatus: { status: 'ok' },
          },
        ],
      },
      '页面批注摘要',
      (bytes, mime) => {
        const ref: GatewayArtifactRef = { path: '/tmp/shot-1.png', name: 'shot-1.png', mime, bytes: bytes.byteLength, sha256: 'abc' }
        saved.push(ref)
        return ref
      },
    )
    expect(payload).toBeDefined()
    expect(saved).toHaveLength(1)
    const serialized = JSON.stringify(payload)
    expect(serialized).not.toContain(TINY_PNG_BASE64)
    expect(serialized).not.toContain('secret123')
    expect(serialized).not.toContain('abc999')
    expect(serialized).not.toContain('secretTail')
    expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    const item = (payload!['items'] as Record<string, unknown>[])[0]!
    expect(item['artifact']).toEqual(saved[0])
    expect(item['ax']).toContain('button "提交"')
    expect(payload!['artifactCount']).toBe(1)
  })

  it('extractChallengeSignal only escalates blocking state and ignores weak/insufficient/probe_failed', () => {
    for (const state of ['weak', 'insufficient', 'probe_failed', 'absent']) {
      expect(extractChallengeSignal('webpage_snapshot', { session_id: 't1' }, {
        ok: true,
        data: { session_id: 't1', challenge: { state, resolved: false, kinds: ['turnstile'], hint: 'hint' } },
      })).toBeUndefined()
      expect(extractChallengeSignal('webpage_interact', { session_id: 't1' }, {
        ok: false,
        data: { session_id: 't1', challenge: { state, resolved: false, kinds: ['turnstile'] } },
        error: { code: 'BROWSER_TIMEOUT', message: 'timeout' },
      })).toBeUndefined()
    }
    expect(extractChallengeSignal('webpage_snapshot', { session_id: 't1' }, {
      ok: true,
      data: { session_id: 't1', challenge: { state: 'blocking', resolved: false, kinds: ['turnstile'], hint: 'verify' } },
    })).toEqual({
      tabId: 't1',
      blocking: true,
      kinds: ['turnstile'],
      hint: 'verify',
      triggerElicitation: false,
    })
    expect(extractChallengeSignal('webpage_interact', { session_id: 't1' }, {
      ok: false,
      error: { code: 'BROWSER_CHALLENGE_UNRESOLVED', message: 'challenge page remained unresolved (kinds=recaptcha)' },
    })).toEqual({
      tabId: 't1',
      blocking: true,
      kinds: ['recaptcha'],
      triggerElicitation: true,
    })
    expect(extractChallengeSignal('webpage_snapshot', { session_id: 't1', query: 'foo' }, {
      ok: true,
      data: { session_id: 't1' },
    })).toBeUndefined()
    expect(extractChallengeSignal('webpage_snapshot', { session_id: 't1' }, {
      ok: true,
      data: { session_id: 't1' },
    })).toEqual({
      tabId: 't1',
      blocking: false,
      kinds: [],
      triggerElicitation: false,
    })
  })

  it('delivers annotation.submitted strictly to the owning ext:* session and persists artifact', async () => {
    const root = tempDir()
    const browser = new FakeBrowser()
    const identity: InstanceIdentity = { instanceId: 'test-ann', discoveryRoot: join(root, 'gw'), dataRoot: join(root, 'data'), sessionRoot: join(root, 'sessions') }
    const server = new GatewayServer({
      identity,
      pluginVersion: '1.0.0',
      provider: 'electron',
      definitions: new Map([['webpage_tabs', makeDefinition('webpage_tabs')]]),
      browser: browser as unknown as BrowserRuntime,
    })
    await server.start()
    try {
      const client = new GatewayClient({ instanceId: identity.instanceId, file: readDiscoveryFile(discoveryFilePath(identity))! })
      const owner = await client.createSession({ clientType: 'mcp', displayName: 'Owner' })
      const other = await client.createSession({ clientType: 'mcp', displayName: 'Other' })
      browser.owned.set('t9', `ext:${owner.sessionId}`)

      const ownerEvents: GatewayEdgeEvent[] = []
      const otherEvents: GatewayEdgeEvent[] = []
      const abort = new AbortController()
      const ownerStream = client.streamEvents({
        token: owner.token,
        names: ['annotation.submitted'],
        signal: abort.signal,
        onEvent: (event) => { ownerEvents.push(event) },
      })
      const otherStream = client.streamEvents({
        token: other.token,
        names: ['annotation.submitted'],
        signal: abort.signal,
        onEvent: (event) => { otherEvents.push(event) },
      })
      await new Promise(resolve => setTimeout(resolve, 60))

      // 伪造 other 会话投递 owner 标签必须被拒绝。
      expect(dispatchGatewayAnnotationBatch({
        ownerId: `ext:${other.sessionId}`,
        text: 'spoof',
        batch: { id: 'b-spoof', tabId: 't9', url: 'https://a.test', title: 'A', items: [{ id: 'x', comment: 'bad' }] },
      })).toBe(false)

      // 合法 owner 会话收到带落盘图片路径与 AX 树的完整三元组。
      expect(dispatchGatewayAnnotationBatch({
        ownerId: `ext:${owner.sessionId}`,
        text: '1. [button] 按钮太小',
        batch: {
          id: 'b-ok',
          tabId: 't9',
          url: 'https://a.test/?token=hidden',
          title: 'A',
          createdAt: Date.now(),
          items: [{
            id: 'ann-1',
            comment: '按钮太小',
            url: 'https://a.test/?token=hidden',
            target: { kind: 'element', selector: '#ok', tag: 'button', text: 'OK' },
            ax: '- button "OK"',
            image: { data: TINY_PNG_BASE64, mediaType: 'image/png', width: 1, height: 1 },
            evidenceStatus: { status: 'ok' },
          }],
        },
      })).toBe(true)

      await new Promise(resolve => setTimeout(resolve, 120))
      abort.abort()
      await Promise.allSettled([ownerStream, otherStream])

      expect(otherEvents).toHaveLength(0)
      expect(ownerEvents).toHaveLength(1)
      const data = ownerEvents[0]!.data
      expect(data['tab']).toBe('#9')
      expect(JSON.stringify(data)).not.toContain('hidden')
      expect(JSON.stringify(data)).not.toContain(TINY_PNG_BASE64)
      const item = (data['items'] as Record<string, unknown>[])[0]!
      expect(item['ax']).toBe('- button "OK"')
      const artifact = item['artifact'] as GatewayArtifactRef
      expect(artifact.mime).toBe('image/png')
      expect(readFileSync(artifact.path).byteLength).toBeGreaterThan(0)
    } finally {
      await server.dispose()
    }
  })

  it('highlights blocking challenge, elicits human_takeover, and re-observes on release without replaying write', async () => {
    const root = tempDir()
    const browser = new FakeBrowser()
    const challengeCalls: GatewayChallengeState[] = []
    let elicitationShown = 0
    setGatewayWindowChannel({
      pushState: () => undefined,
      showElicitation: () => { elicitationShown += 1 },
      clearElicitation: () => undefined,
      setChallengeState: (state) => { challengeCalls.push(state) },
    })
    let interactCalls = 0
    let snapshotCalls = 0
    const definitions = new Map<string, ToolDefinition>([
      ['webpage_interact', makeDefinition('webpage_interact', async () => {
        interactCalls += 1
        throw new BrowserError('challenge page remained unresolved (kinds=turnstile)', 'BROWSER_CHALLENGE_UNRESOLVED')
      })],
      ['webpage_snapshot', makeDefinition('webpage_snapshot', async () => {
        snapshotCalls += 1
        return { session_id: 't3', outline: 'ok' }
      })],
    ])
    const identity: InstanceIdentity = { instanceId: 'test-chl', discoveryRoot: join(root, 'gw'), dataRoot: join(root, 'data'), sessionRoot: join(root, 'sessions') }
    const server = new GatewayServer({
      identity,
      pluginVersion: '1.0.0',
      provider: 'electron',
      definitions,
      browser: browser as unknown as BrowserRuntime,
    })
    await server.start()
    try {
      const client = new GatewayClient({ instanceId: identity.instanceId, file: readDiscoveryFile(discoveryFilePath(identity))! })
      const session = await client.createSession({ clientType: 'mcp', displayName: 'Verifier', clientCapabilities: { elicitation: true } })
      browser.owned.set('t3', `ext:${session.sessionId}`)
      const releasedEvents: GatewayEdgeEvent[] = []
      const abort = new AbortController()
      const stream = client.streamEvents({
        token: session.token,
        names: ['human.takeover_released'],
        signal: abort.signal,
        onEvent: (event) => { releasedEvents.push(event) },
      })
      await new Promise(resolve => setTimeout(resolve, 40))

      const res = await client.invoke({
        token: session.token,
        requestId: 'req-chl-1',
        tool: 'webpage_interact',
        args: { session_id: 't3', action: 'click', ref: 'e1' },
      })
      expect('status' in res && res.status).toBe('elicitation_required')
      expect(elicitationShown).toBe(1)
      expect(challengeCalls[0]).toEqual({ tabId: 't3', blocking: true, kinds: ['turnstile'] })
      expect(interactCalls).toBe(1)

      const elicitationId = ('elicitation' in res && res.elicitation !== undefined) ? res.elicitation.id : ''
      const resolved = await client.respondElicitation(session.token, elicitationId, { action: 'released' })
      expect(resolved.status).toBe('completed')
      expect(interactCalls).toBe(1)
      expect(snapshotCalls).toBe(1)
      expect(challengeCalls.some(c => c.tabId === 't3' && c.blocking === false)).toBe(true)

      await new Promise(resolve => setTimeout(resolve, 80))
      abort.abort()
      await Promise.allSettled([stream])
      expect(releasedEvents).toHaveLength(1)
    } finally {
      await server.dispose()
    }
  })

  it('never highlights or elicits when challenge state is weak or insufficient', async () => {
    const root = tempDir()
    const browser = new FakeBrowser()
    const challengeCalls: GatewayChallengeState[] = []
    let elicitationShown = 0
    setGatewayWindowChannel({
      pushState: () => undefined,
      showElicitation: () => { elicitationShown += 1 },
      setChallengeState: (state) => { challengeCalls.push(state) },
    })
    const definitions = new Map<string, ToolDefinition>([
      ['webpage_snapshot', makeDefinition('webpage_snapshot', async () => ({
        session_id: 't4',
        challenge: { state: 'weak', resolved: false, kinds: ['turnstile'], hint: 'article mention' },
      }))],
    ])
    const identity: InstanceIdentity = { instanceId: 'test-weak', discoveryRoot: join(root, 'gw'), dataRoot: join(root, 'data'), sessionRoot: join(root, 'sessions') }
    const server = new GatewayServer({
      identity,
      pluginVersion: '1.0.0',
      provider: 'electron',
      definitions,
      browser: browser as unknown as BrowserRuntime,
    })
    await server.start()
    try {
      const client = new GatewayClient({ instanceId: identity.instanceId, file: readDiscoveryFile(discoveryFilePath(identity))! })
      const session = await client.createSession({ clientType: 'mcp', displayName: 'Verifier', clientCapabilities: { elicitation: true } })
      browser.owned.set('t3', `ext:${session.sessionId}`)
      const res = await client.invoke({
        token: session.token,
        requestId: 'req-weak-1',
        tool: 'webpage_snapshot',
        args: { session_id: 't4' },
      })
      expect('ok' in res && res.ok).toBe(true)
      expect(challengeCalls).toHaveLength(0)
      expect(elicitationShown).toBe(0)
    } finally {
      await server.dispose()
    }
  })
})
