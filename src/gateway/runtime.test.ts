import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { InstanceIdentity } from './discovery.ts'
import {
  createGatewayRuntimeController,
  gatewayPreferencePath,
  readGatewayPreference,
  resolveInitialGatewayEnabled,
  writeGatewayPreference,
  type GatewayServerLike,
} from './runtime.ts'
import type { GatewayEventView } from './types.ts'

const temps: string[] = []
function makeIdentity(): InstanceIdentity {
  const root = mkdtempSync(join(tmpdir(), 'webops-rt-'))
  temps.push(root)
  return {
    instanceId: 'portable-test',
    dataRoot: root,
    discoveryRoot: join(root, 'gateways'),
    sessionRoot: join(root, 'sessions'),
  }
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function sampleView(overrides: Partial<GatewayEventView> = {}): GatewayEventView {
  return {
    enabled: true,
    connected: true,
    bootId: 'boot-a',
    seq: 2,
    running: 1,
    maxHistory: 500,
    truncated: false,
    updatedAt: 1_700_000_000_000,
    events: [{
      bootId: 'boot-a',
      seq: 1,
      requestId: 'req-1',
      source: 'CLI',
      sessionShort: 'ABC',
      tab: 't1',
      tool: 'webpage_navigate',
      time: 100,
      status: 'success',
    }],
    attribution: { t1: { source: 'CLI', sessionShort: 'ABC' } },
    ...overrides,
  }
}

describe('gateway preference resolution', () => {
  it('defaults to enabled, respects config, preference file, and env override in strict order', () => {
    const identity = makeIdentity()
    expect(resolveInitialGatewayEnabled({}, identity, undefined)).toEqual({ enabled: true, lockedByEnv: false, source: 'config' })
    expect(resolveInitialGatewayEnabled({}, identity, false)).toEqual({ enabled: false, lockedByEnv: false, source: 'config' })

    writeGatewayPreference(identity, false)
    expect(readGatewayPreference(identity)).toBe(false)
    expect(resolveInitialGatewayEnabled({}, identity, true)).toEqual({ enabled: false, lockedByEnv: false, source: 'preference' })

    writeGatewayPreference(identity, true)
    expect(resolveInitialGatewayEnabled({}, identity, false)).toEqual({ enabled: true, lockedByEnv: false, source: 'preference' })

    expect(resolveInitialGatewayEnabled({ DSH_WEBOPS_GATEWAY: '0' }, identity, true)).toEqual({ enabled: false, lockedByEnv: true, source: 'env' })
    writeGatewayPreference(identity, false)
    expect(resolveInitialGatewayEnabled({ DSH_WEBOPS_GATEWAY: '1' }, identity, false)).toEqual({ enabled: true, lockedByEnv: true, source: 'env' })
  })

  it('ignores malformed preference files cleanly', () => {
    const identity = makeIdentity()
    writeGatewayPreference(identity, true)
    writeFileSync(gatewayPreferencePath(identity), '{bad json', 'utf8')
    expect(readGatewayPreference(identity)).toBeUndefined()
    expect(resolveInitialGatewayEnabled({}, identity, false)).toEqual({ enabled: false, lockedByEnv: false, source: 'config' })
  })
})

describe('createGatewayRuntimeController', () => {
  it('hot-toggles server on/off, preserves history when paused, and persists preference', async () => {
    const identity = makeIdentity()
    const states: Record<string, unknown>[] = []
    const saved: boolean[] = []
    let activeCount = 0
    let starts = 0
    let disposes = 0
    let lastHooks: { onState: (v: GatewayEventView) => void; onHeartbeat: () => boolean } | undefined

    const controller = createGatewayRuntimeController({
      identity,
      initialEnabled: true,
      lockedByEnv: false,
      createServer: (hooks) => {
        lastHooks = hooks
        const inst: GatewayServerLike = {
          start: async () => {
            starts += 1
            activeCount += 1
            expect(activeCount).toBe(1)
            hooks.onState(sampleView({ bootId: `boot-${String(starts)}` }))
          },
          dispose: async () => {
            disposes += 1
            activeCount -= 1
          },
        }
        return inst
      },
      pushState: s => { states.push(s) },
      pushHeartbeat: () => true,
      savePreference: enabled => { saved.push(enabled) },
      log: () => undefined,
    })

    await controller.ready()
    expect(controller.isEnabled()).toBe(true)
    expect(starts).toBe(1)
    expect(states.at(-1)).toMatchObject({ available: true, enabled: true, connected: true, busy: false, instanceId: 'portable-test' })

    await controller.setEnabled(false)
    expect(controller.isEnabled()).toBe(false)
    expect(disposes).toBe(1)
    expect(saved).toEqual([false])
    const paused = states.at(-1)!
    expect(paused).toMatchObject({ available: true, enabled: false, connected: false, busy: false, running: 0, attribution: {} })
    expect(paused.events).toHaveLength(1)
    // 已关闭后旧实例迟到的 onState 不得覆盖暂停态。
    lastHooks?.onState(sampleView({ seq: 99 }))
    expect(states.at(-1)).toMatchObject({ enabled: false, connected: false })

    await controller.setEnabled(true)
    expect(controller.isEnabled()).toBe(true)
    expect(starts).toBe(2)
    expect(saved).toEqual([false, true])

    await controller.dispose()
    expect(disposes).toBe(2)
    // 宿主退出不得覆盖用户偏好。
    expect(saved).toEqual([false, true])
  })

  it('reports start failures without crashing or persisting enabled=true', async () => {
    const identity = makeIdentity()
    const states: Record<string, unknown>[] = []
    const saved: boolean[] = []
    let disposed = 0

    const controller = createGatewayRuntimeController({
      identity,
      initialEnabled: false,
      lockedByEnv: false,
      createServer: () => ({
        start: async () => { throw new Error('port busy') },
        dispose: async () => { disposed += 1 },
      }),
      pushState: s => { states.push(s) },
      pushHeartbeat: () => true,
      savePreference: enabled => { saved.push(enabled) },
      log: () => undefined,
    })

    expect(states.at(-1)).toMatchObject({ available: true, enabled: false, connected: false })
    await controller.setEnabled(true)
    expect(controller.isEnabled()).toBe(false)
    expect(disposed).toBe(1)
    expect(saved).toEqual([])
    expect(states.at(-1)).toMatchObject({ available: true, enabled: false, connected: false, busy: false, error: 'port busy' })
  })

  it('refuses toggle when locked by environment variable', async () => {
    const identity = makeIdentity()
    const states: Record<string, unknown>[] = []
    const saved: boolean[] = []

    const controller = createGatewayRuntimeController({
      identity,
      initialEnabled: false,
      lockedByEnv: true,
      createServer: () => { throw new Error('must not start') },
      pushState: s => { states.push(s) },
      pushHeartbeat: () => true,
      savePreference: enabled => { saved.push(enabled) },
      log: () => undefined,
    })

    await controller.setEnabled(true)
    expect(controller.isEnabled()).toBe(false)
    expect(saved).toEqual([])
    expect(states.at(-1)).toMatchObject({ available: true, enabled: false, lockedByEnv: true })
  })
})
