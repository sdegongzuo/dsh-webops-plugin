const { loadEgressConfig, resolveEgress } = require('./egress-proxy.cjs')

/** 管理各 egress 出口对应的 Electron session 分区、代理应用状态与退出落盘。 */
function createEgressSessionManager({ session, getUserDataDir, userAgent }) {
  const egressSessions = new Map()

  function loadConfig() {
    return loadEgressConfig({ userDataDir: getUserDataDir() })
  }

  function resolve({ explicit, url } = {}) {
    return resolveEgress(loadConfig(), { explicit, url })
  }

  async function ensureSession(resolved) {
    if (resolved.mode === 'system') return session.defaultSession
    const proxyKey = resolved.mode === 'direct' ? 'direct' : `fixed:${resolved.proxyRules}`
    let state = egressSessions.get(resolved.partition)
    if (state === undefined) {
      const ses = session.fromPartition(resolved.partition)
      if (userAgent !== undefined) ses.setUserAgent(userAgent)
      state = { session: ses, proxyKey: undefined, ready: undefined }
      egressSessions.set(resolved.partition, state)
    }
    if (state.proxyKey !== proxyKey || state.ready === undefined) {
      const proxyConfig = resolved.mode === 'direct'
        ? { mode: 'direct' }
        : { mode: 'fixed_servers', proxyRules: resolved.proxyRules, proxyBypassRules: '<local>' }
      const pending = Promise.resolve(state.session.setProxy(proxyConfig))
      state.proxyKey = proxyKey
      state.ready = pending.catch(error => {
        if (state.ready === pending) {
          state.proxyKey = undefined
          state.ready = undefined
        }
        throw error
      })
    }
    await state.ready
    return state.session
  }

  async function flushAll() {
    const sessionsToFlush = [session.defaultSession, ...Array.from(egressSessions.values(), item => item.session)]
    for (const ses of sessionsToFlush) {
      ses.flushStorageData()
      await ses.cookies.flushStore()
    }
  }

  return {
    ensureSession,
    flushAll,
    loadConfig,
    resolve,
  }
}

module.exports = { createEgressSessionManager }
