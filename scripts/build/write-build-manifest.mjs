import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 构建哈希覆盖 lib/ 与 peripheral/lib/ 的实际运行产物（排除 manifest 自身与 sourcemap），确保运行态与编译产物一致。
function listFiles(dir, root = dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) listFiles(full, root, out)
    else if (entry.isFile()) {
      const rel = relative(root, full).replaceAll(String.fromCharCode(92), "/")
      if (entry.name === "build-manifest.json" || rel.endsWith(".map")) continue
      out.push({ full, rel })
    }
  }
  return out
}

export function computeBuildSha(repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)))) {
  const entries = [...listFiles(join(repoRoot, "lib")), ...listFiles(join(repoRoot, "peripheral/lib"))]
  entries.sort((a, b) => a.full.localeCompare(b.full))
  const hash = createHash("sha256")
  const files = []
  for (const item of entries) {
    const key = relative(repoRoot, item.full).replaceAll(String.fromCharCode(92), "/")
    const content = readFileSync(item.full)
    const fileHash = createHash("sha256").update(content).digest("hex")
    files.push({ path: key, sha256: fileHash, bytes: content.length })
    hash.update(key + ":" + fileHash + "\n")
  }
  return { buildSha: hash.digest("hex"), fileCount: files.length }
}

export function writeBuildManifest(repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)))) {
  const { buildSha, fileCount } = computeBuildSha(repoRoot)
  const manifest = { buildSha, fileCount }
  for (const dir of ["lib", "peripheral/lib"]) {
    const targetDir = join(repoRoot, dir)
    if (existsSync(targetDir)) writeFileSync(join(targetDir, "build-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8")
  }
  return manifest
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = writeBuildManifest()
  process.stdout.write("build-manifest written: " + manifest.buildSha + " (" + manifest.fileCount + " files)\n")
}
