const { readFileSync } = require('node:fs')
const { basename, dirname, join } = require('node:path')
const { parseLocalEnv } = require('./video-download-config.cjs')

const SYSTEM_EGRESS = 'system'
const DIRECT_EGRESS = 'direct'
const EGRESS_CONFIG_FILENAME = 'egress-proxy.json'
const EGRESS_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/u
const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:', 'socks4:', 'socks5:'])

const ENV_KEYS = {
  default: 'DSH_BROWSER_EGRESS_DEFAULT',
  profiles: 'DSH_BROWSER_EGRESS_PROFILES',
  rules: 'DSH_BROWSER_EGRESS_RULES',
}

function egressParamError(message) {
  const error = new Error(message)
  error.code = 'BROWSER_INVALID_PARAMS'
  return error
}

function normalizeEgressName(raw) {
  if (typeof raw !== 'string') throw egressParamError('egress 名称必须是字符串')
  const name = raw.trim().toLowerCase()
  if (!EGRESS_NAME_RE.test(name)) {
    throw egressParamError(`egress 名称无效（${String(raw)}）：仅允许字母开头及字母/数字/_/-（最多 32 位）`)
  }
  return name
}

function validateProxyUrl(raw, profileName) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`egress 代理配置 ${profileName} 缺少代理 URL`)
  }
  let parsed
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw new Error(`egress 代理配置 ${profileName} 不是合法 URL`)
  }
  if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`egress 代理配置 ${profileName} 仅支持 http/https/socks4/socks5 协议`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`egress 代理配置 ${profileName} 不允许包含用户名或密码`)
  }
  if (parsed.hostname === '' || parsed.port === '') {
    throw new Error(`egress 代理配置 ${profileName} 必须包含 host:port`)
  }
  if (parsed.search !== '' || parsed.hash !== '' || (parsed.pathname !== '/' && parsed.pathname !== '')) {
    throw new Error(`egress 代理配置 ${profileName} 不能包含路径、query 或 hash`)
  }
  const normalized = `${parsed.protocol}//${parsed.host}`
  return { url: normalized, proxyRules: normalized }
}

function normalizeDomain(raw) {
  if (typeof raw !== 'string') throw new Error(`egress 域名规则无效：${String(raw)}`)
  let domain = raw.trim().toLowerCase()
  if (domain.startsWith('*.')) domain = domain.slice(2)
  domain = domain.replace(/\.+$/u, '')
  if (domain === '' || /[\s/\\:?#@]/u.test(domain)) {
    throw new Error(`egress 域名规则无效：${String(raw)}`)
  }
  return domain
}

function parseProfilesValue(raw, source) {
  if (raw === undefined || raw === null || raw === '') return {}
  let obj = raw
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch (error) {
      throw new Error(`无法解析 ${source}（应为 JSON 对象）：${error.message}`)
    }
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    throw new Error(`${source} 必须是 JSON 对象（{ "name": "http://127.0.0.1:7897" }）`)
  }
  const profiles = {}
  for (const [rawName, rawUrl] of Object.entries(obj)) {
    const name = normalizeEgressName(rawName)
    if (name === SYSTEM_EGRESS || name === DIRECT_EGRESS) {
      throw new Error(`${source} 不能覆盖内置 egress 名称：${name}`)
    }
    const value = typeof rawUrl === 'string' ? rawUrl : rawUrl?.url
    profiles[name] = validateProxyUrl(value, name)
  }
  return profiles
}

function parseRulesValue(raw, source) {
  if (raw === undefined || raw === null || raw === '') return {}
  let entries
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return {}
    if (trimmed.startsWith('{')) {
      let parsed
      try {
        parsed = JSON.parse(trimmed)
      } catch (error) {
        throw new Error(`无法解析 ${source}（应为 JSON 对象或 domain=egress 列表）：${error.message}`)
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`${source} 必须是 JSON 对象或 domain=egress 列表`)
      }
      entries = Object.entries(parsed)
    } else {
      entries = trimmed.split(',').map(part => {
        const at = part.indexOf('=')
        if (at <= 0 || at === part.length - 1) {
          throw new Error(`${source} 条目格式无效（应为 domain=egress）：${part.trim()}`)
        }
        return [part.slice(0, at), part.slice(at + 1)]
      })
    }
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    entries = Object.entries(raw)
  } else {
    throw new Error(`${source} 必须是 JSON 对象或 domain=egress 列表`)
  }
  const rules = {}
  for (const [rawDomain, rawTarget] of entries) {
    rules[normalizeDomain(rawDomain)] = normalizeEgressName(rawTarget)
  }
  return rules
}

function readPortableEnv(env, execPath) {
  const appDir = dirname(execPath)
  const portableEnvPath = env.DSH_BROWSER_ELECTRON_HOST && basename(appDir).toLowerCase() === 'app'
    ? join(dirname(appDir), '.env.local')
    : undefined
  if (!portableEnvPath) return {}
  try {
    return Object.fromEntries(parseLocalEnv(readFileSync(portableEnvPath, 'utf8')))
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw new Error(`无法读取便携环境配置 ${portableEnvPath}：${error.message}`)
  }
}

function readEgressFile(userDataDir) {
  if (!userDataDir) return { data: {}, configPath: undefined }
  const configPath = join(userDataDir, EGRESS_CONFIG_FILENAME)
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('根节点必须是 JSON 对象')
    }
    return { data: parsed, configPath }
  } catch (error) {
    if (error.code === 'ENOENT') return { data: {}, configPath }
    throw new Error(`无法读取 egress 配置文件 ${configPath}：${error.message}`)
  }
}

function formatEgressOptions(config) {
  return [SYSTEM_EGRESS, DIRECT_EGRESS, ...Object.keys(config.profiles).sort()]
}

function assertKnownEgress(config, name, source) {
  if (name === SYSTEM_EGRESS || name === DIRECT_EGRESS || Object.hasOwn(config.profiles, name)) return name
  const message = `${source} 指定的 egress "${name}" 未配置；可用选项：${formatEgressOptions(config).join(', ')}`
  throw source === '请求参数 egress' ? egressParamError(message) : new Error(message)
}

/** 环境变量优先于 userData/egress-proxy.json，便携版 .env.local 仅补默认值。 */
function loadEgressConfig({ env = process.env, execPath = process.execPath, userDataDir } = {}) {
  const portable = readPortableEnv(env, execPath)
  const { data: fileData, configPath } = readEgressFile(userDataDir)

  const profiles = {
    ...parseProfilesValue(portable[ENV_KEYS.profiles], ENV_KEYS.profiles),
    ...parseProfilesValue(fileData.profiles, configPath ?? EGRESS_CONFIG_FILENAME),
    ...parseProfilesValue(env[ENV_KEYS.profiles], ENV_KEYS.profiles),
  }

  const rules = {
    ...parseRulesValue(portable[ENV_KEYS.rules], ENV_KEYS.rules),
    ...parseRulesValue(fileData.rules, configPath ?? EGRESS_CONFIG_FILENAME),
    ...parseRulesValue(env[ENV_KEYS.rules], ENV_KEYS.rules),
  }

  const rawDefault = env[ENV_KEYS.default] ?? fileData.default ?? portable[ENV_KEYS.default] ?? SYSTEM_EGRESS
  const defaultName = normalizeEgressName(rawDefault)

  const config = { default: defaultName, profiles, rules, ...(configPath ? { configPath } : {}) }
  assertKnownEgress(config, defaultName, '默认 egress')
  for (const [domain, target] of Object.entries(rules)) {
    assertKnownEgress(config, target, `域名规则 "${domain}"`)
  }
  return config
}

function matchDomainRule(rules, hostname) {
  const host = typeof hostname === 'string' ? hostname.trim().toLowerCase().replace(/\.+$/u, '') : ''
  if (host === '') return undefined
  let matchedDomain
  let matchedEgress
  for (const [domain, target] of Object.entries(rules)) {
    if (host === domain || host.endsWith(`.${domain}`)) {
      if (matchedDomain === undefined || domain.length > matchedDomain.length) {
        matchedDomain = domain
        matchedEgress = target
      }
    }
  }
  return matchedEgress
}

function extractHostname(url) {
  if (typeof url !== 'string' || url.trim() === '') return undefined
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return parsed.hostname
  } catch {
    return undefined
  }
}

function describeEgress(config, name, explicit) {
  if (name === SYSTEM_EGRESS) {
    return { name, mode: 'system', explicit }
  }
  if (name === DIRECT_EGRESS) {
    return { name, mode: 'direct', partition: 'persist:egress-direct', explicit }
  }
  const profile = config.profiles[name]
  return {
    name,
    mode: 'fixed_servers',
    partition: `persist:egress-profile-${name}`,
    proxyRules: profile.proxyRules,
    explicit,
  }
}

function resolveEgress(config, { explicit, url } = {}) {
  if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') {
    const name = assertKnownEgress(config, normalizeEgressName(String(explicit)), '请求参数 egress')
    return describeEgress(config, name, true)
  }
  const hostname = extractHostname(url)
  const ruleTarget = hostname === undefined ? undefined : matchDomainRule(config.rules, hostname)
  if (ruleTarget !== undefined) {
    return describeEgress(config, ruleTarget, false)
  }
  return describeEgress(config, config.default, false)
}

module.exports = {
  DIRECT_EGRESS,
  EGRESS_CONFIG_FILENAME,
  SYSTEM_EGRESS,
  formatEgressOptions,
  loadEgressConfig,
  matchDomainRule,
  normalizeEgressName,
  resolveEgress,
  validateProxyUrl,
}
