import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const harnessRoot = process.argv[2]
if (harnessRoot === undefined || harnessRoot === '') {
  console.error('用法: node scripts/build/release-age-override.mjs <harness 根目录>')
  process.exit(1)
}
const target = join(harnessRoot, 'apps', 'desktop', 'scripts', 'prepare-dsh.ts')
if (!existsSync(target)) {
  console.error(`release-age-override: 找不到目标文件 ${target}`)
  process.exit(1)
}

const before = readFileSync(target, 'utf8')
const OLD = "runPnpm(['install', '--lockfile-only'])"
const NEW = "runPnpm(['install', '--lockfile-only', '--config.minimumReleaseAge=0'])"

if (before.includes(NEW)) {
  console.log('release-age-override: 已注入过，跳过（幂等）')
  process.exit(0)
}
const count = before.split(OLD).length - 1
if (count !== 1) {
  console.error(`release-age-override: 期望恰好 1 处注入点，实际 ${count} 处，拒绝猜测性替换`)
  process.exit(1)
}
writeFileSync(target, before.replace(OLD, NEW))
console.log('release-age-override: 已注入 --config.minimumReleaseAge=0（仅本次 CI 的一次性 harness）')
