import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const LOCAL_LLM_KEY_NAMES = ['UNISOUND_API_KEY', 'DEEPSEEK_API_KEY', 'OPENROUTER_API_KEY', 'ARK_API_KEY'] as const

function unquote(raw: string): string {
  const text = raw.trim()
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1)
  }
  return text
}

export function parseCredentialRefs(text: string): Record<string, string> {
  const refs: Record<string, string> = {}
  let section = ''
  for (const line of text.split(/\r?\n/)) {
    if (/^refs:\s*$/u.test(line)) { section = 'refs'; continue }
    if (/^[A-Za-z]/u.test(line)) { section = ''; continue }
    const match = /^  ([A-Za-z0-9_]+):\s*(.*)$/u.exec(line)
    if (section === 'refs' && match?.[1] !== undefined) {
      refs[match[1]] = unquote(match[2] ?? '')
    }
  }
  return refs
}

function isPortableRoot(root: string): boolean {
  return existsSync(join(root, 'app')) && existsSync(join(root, 'home'))
}

function portableRoots(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = []
  const explicit = (env['DSH_PORTABLE_ROOT'] ?? '').trim()
  if (explicit !== '') roots.push(resolve(explicit))
  const dshHome = (env['DSH_HOME'] ?? '').trim()
  if (dshHome !== '') roots.push(resolve(dshHome, '..'))
  return [...new Set(roots)].filter(root => isPortableRoot(root))
}

function credentialFiles(env: NodeJS.ProcessEnv): string[] {
  return portableRoots(env)
    .map(root => join(root, 'home', '.credentials.yaml'))
    .filter(path => existsSync(path))
}

export interface LocalLlmKeyHit {
  readonly name: string
  readonly source: string
}

export function applyLocalLlmKey(env: NodeJS.ProcessEnv = process.env): LocalLlmKeyHit | undefined {
  for (const name of LOCAL_LLM_KEY_NAMES) {
    if ((env[name] ?? '').trim() !== '') return { name, source: 'env' }
  }
  for (const file of credentialFiles(env)) {
    const refs = parseCredentialRefs(readFileSync(file, 'utf8'))
    for (const name of LOCAL_LLM_KEY_NAMES) {
      const value = refs[name]
      if (typeof value === 'string' && value.trim() !== '') {
        env[name] = value
        return { name, source: file }
      }
    }
  }
  return undefined
}
