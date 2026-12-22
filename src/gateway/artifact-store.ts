import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { GatewayArtifactRef } from './types.ts'

export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const DEFAULT_ARTIFACT_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_ARTIFACT_CAPACITY_BYTES = 200 * 1024 * 1024

export function defaultGatewayDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['DSH_WEBOPS_DATA_DIR']?.trim()
  if (override !== undefined && override.length > 0) return override
  const local = env['LOCALAPPDATA']?.trim() || join(homedir(), 'AppData', 'Local')
  return join(local, 'dsh-webops')
}

const OWN_FILE = /^shots\/shot-[a-f0-9]{16}\.(png|jpg|webp)$/u

export class GatewayArtifactStore {
  readonly root: string
  private readonly maxImageBytes: number
  private readonly ttlMs: number
  private readonly capacityBytes: number
  private estimatedBytes = 0
  private writesSinceSweep = 0

  constructor(options: {
    readonly root: string
    readonly instanceId?: string
    readonly maxImageBytes?: number
    readonly ttlMs?: number
    readonly capacityBytes?: number
  }) {
    this.root = options.instanceId === undefined ? join(options.root, 'shots') : join(options.root, 'shots', options.instanceId)
    this.maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES
    this.ttlMs = options.ttlMs ?? DEFAULT_ARTIFACT_TTL_MS
    this.capacityBytes = options.capacityBytes ?? DEFAULT_ARTIFACT_CAPACITY_BYTES
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    this.sweep()
  }

  saveImage(data: Uint8Array, mime: string): GatewayArtifactRef {
    if (!Number.isFinite(data.byteLength) || data.byteLength <= 0) throw new Error('截图数据为空')
    if (data.byteLength > this.maxImageBytes) {
      throw new Error(`截图超过单次图像上限（${String(data.byteLength)} > ${String(this.maxImageBytes)} 字节）`)
    }
    const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png'
    const name = `shot-${randomBytes(8).toString('hex')}.${ext}`
    const path = join(this.root, name)
    writeFileSync(path, data, { mode: 0o600 })
    this.estimatedBytes += data.byteLength
    this.writesSinceSweep += 1
    // 长驻实例不能只靠启动时清理；累计写入达阈值或显著超容量时异步级回收，避免紧邻连拍误删刚返回的产物路径。
    if (this.writesSinceSweep >= 32 || this.estimatedBytes > this.capacityBytes * 2) {
      this.sweep(Date.now(), path)
    }
    return {
      path,
      name,
      mime,
      bytes: data.byteLength,
      sha256: createHash('sha256').update(data).digest('hex'),
    }
  }

  sweep(now = Date.now(), protectPath?: string): void {
    let entries: string[]
    try {
      entries = readdirSync(this.root)
    } catch {
      return
    }
    const files: { path: string; mtime: number; size: number }[] = []
    for (const name of entries) {
      const path = join(this.root, name)
      const rel = `shots/${name}`
      // 只清理本功能命名规则生成的文件，不碰该目录里用户放的其他内容。
      if (!OWN_FILE.test(rel)) continue
      try {
        const stat = statSync(path)
        if (!stat.isFile()) continue
        if (now - stat.mtimeMs > this.ttlMs) {
          unlinkSync(path)
          continue
        }
        files.push({ path, mtime: stat.mtimeMs, size: stat.size })
      } catch {
      }
    }
    let total = files.reduce((sum, file) => sum + file.size, 0)
    this.writesSinceSweep = 0
    if (total <= this.capacityBytes) {
      this.estimatedBytes = total
      return
    }
    files.sort((a, b) => a.mtime - b.mtime)
    for (const file of files) {
      if (total <= this.capacityBytes) break
      if (file.path === protectPath) continue
      try {
        unlinkSync(file.path)
        total -= file.size
      } catch {
      }
    }
    this.estimatedBytes = total
  }
}
