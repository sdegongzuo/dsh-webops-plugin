import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import * as localEnv from '../local-env.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const appDir = join(here, 'input-swallow-probe')

const electron = process.env['DSH_ELECTRON_BIN'] ?? localEnv.harnessElectronBin()
if (!existsSync(electron)) {
  console.error(`找不到 Electron 二进制：${electron}`)
  console.error('用 DSH_ELECTRON_BIN 指一个，或先按 docs/portable-install.md 把 harness 准备好。')
  process.exit(1)
}

const environment = { ...process.env }
delete environment['ELECTRON_RUN_AS_NODE']

const child = spawn(electron, ['.'], { cwd: appDir, env: environment, stdio: 'inherit' })
child.on('error', (error) => {
  console.error(`起 Electron 失败：${error.message}`)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  if (signal !== null) {
    console.error(`探针被信号 ${signal} 打断`)
    process.exit(1)
  }
  process.exit(code ?? 1)
})
