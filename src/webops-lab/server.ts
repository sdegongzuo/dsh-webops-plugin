import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handleCrossOriginRoute, handleScenarioRoute } from './scenarios/router.ts'
import {
  emptyScenariosState,
  LAB_SCENARIO_LIST,
  resetScenariosState,
  type LabScenarioId,
  type LabScenarioMeta,
  type LabScenariosState,
} from './scenarios/types.ts'

export { LAB_SCENARIO_LIST, type LabScenarioId, type LabScenarioMeta, type LabScenariosState }

export interface LabState {
  submit: number
  slow: number
  fast: number
  echo: Record<string, number>
  uploadCount: number
  uploadNames: string[]
  exportCount: number
  buttonClicks: number
  spa: number
  dialogPosts: number
}

export interface LabServer {
  readonly port: number
  readonly origin: string
  readonly crossOriginPort: number
  readonly crossOrigin: string
  readonly scenarios: readonly LabScenarioMeta[]
  state(): LabState
  scenariosState(): LabScenariosState
  reset(caseName?: string): void
  close(): Promise<void>
}

const PAGE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/webops-lab/page.html'))
const EXPORT_BODY = 'LAB-EXPORT-1\n'

function emptyState(): LabState {
  return {
    submit: 0, slow: 0, fast: 0, echo: {}, uploadCount: 0, uploadNames: [],
    exportCount: 0, buttonClicks: 0, spa: 0, dialogPosts: 0,
  }
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
    request.on('end', () => resolve(Buffer.concat(chunks)))
    request.on('error', reject)
  })
}

function filenames(body: Buffer, contentType: string): string[] {
  const matched = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType)
  const boundary = matched?.[1] ?? matched?.[2]
  if (boundary === undefined) return []
  const text = body.toString('latin1')
  return text.split(`--${boundary}`).flatMap(part => {
    const name = /filename="([^"]*)"/.exec(part)?.[1]
    return name === undefined || name.length === 0 ? [] : [name]
  })
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(payload)
}

export async function startLab(host = '127.0.0.1'): Promise<LabServer> {
  let state = emptyState()
  const scenariosState = emptyScenariosState()
  const frameServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${host}`)
    const handled = await handleCrossOriginRoute(request, response, url, scenariosState)
    if (!handled) sendJson(response, 404, { ok: false })
  })
  await new Promise<void>(resolve => frameServer.listen(0, host, resolve))
  const frameAddress = frameServer.address()
  if (frameAddress === null || typeof frameAddress === 'string') {
    await new Promise<void>(resolve => {
      frameServer.closeAllConnections()
      frameServer.close(() => resolve())
    })
    throw new Error('lab 跨源副服没有 TCP 端口')
  }
  const crossOrigin = `http://${host}:${frameAddress.port}`

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (await handleScenarioRoute(request, response, url, scenariosState, crossOrigin)) return
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/lab' || url.pathname.startsWith('/lab/'))) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(PAGE)
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/state') {
      sendJson(response, 200, state)
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/reset') {
      const name = url.searchParams.get('case') ?? 'all'
      if (name === 'all') {
        state = emptyState()
        resetScenariosState(scenariosState, 'all')
      }
      else if (name === 'submit') state.submit = 0
      else if (name === 'slow') state.slow = 0
      else if (name === 'fast') state.fast = 0
      else if (name === 'echo') state.echo = {}
      else if (name === 'upload') { state.uploadCount = 0; state.uploadNames = [] }
      else if (name === 'export') state.exportCount = 0
      else if (name === 'buttons') state.buttonClicks = 0
      else if (name === 'spa') state.spa = 0
      else if (name === 'dialog') state.dialogPosts = 0
      sendJson(response, 200, state)
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/submit') {
      state.submit += 1
      sendJson(response, 200, { ok: true, submit: state.submit })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/fast') {
      state.fast += 1
      sendJson(response, 200, { ok: true, fast: state.fast })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/slow') {
      await new Promise(resolve => setTimeout(resolve, 400))
      state.slow += 1
      sendJson(response, 200, { ok: true, slow: state.slow })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/named') {
      const op = url.searchParams.get('op') ?? ''
      state.echo[op] = (state.echo[op] ?? 0) + 1
      sendJson(response, 200, { ok: true, op, count: state.echo[op] })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/redirect') {
      response.writeHead(302, { location: '/api/fast' })
      response.end()
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/fail') {
      sendJson(response, 422, { ok: false, error: 'business' })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/stream') {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      response.write('partial-')
      response.end('done')
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/upload') {
      const body = await readBody(request)
      const names = filenames(body, request.headers['content-type'] ?? '')
      state.uploadCount += 1
      state.uploadNames.push(...names)
      sendJson(response, 200, { ok: true, uploadCount: state.uploadCount, names })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/export') {
      state.exportCount += 1
      const name = url.searchParams.get('name') ?? 'report.txt'
      response.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': `attachment; filename="${name.replace(/["\r\n]/g, '')}"`,
      })
      response.end(EXPORT_BODY)
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/export-login') {
      state.exportCount += 1
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end('<!doctype html><title>login</title><p>sign in</p>')
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/spa') {
      state.spa += 1
      sendJson(response, 200, { ok: true, spa: state.spa })
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/buttons') {
      state.buttonClicks += 1
      sendJson(response, 200, { ok: true, buttonClicks: state.buttonClicks })
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/dialog') {
      state.dialogPosts += 1
      sendJson(response, 200, { ok: true, dialogPosts: state.dialogPosts })
      return
    }
    sendJson(response, 404, { ok: false })
  })
  await new Promise<void>(resolve => server.listen(0, host, resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('lab 没有 TCP 端口')
  return {
    port: address.port,
    origin: `http://${host}:${address.port}`,
    crossOriginPort: frameAddress.port,
    crossOrigin,
    scenarios: LAB_SCENARIO_LIST,
    state: () => state,
    scenariosState: () => scenariosState,
    reset: (caseName) => {
      if (caseName === undefined || caseName === 'all') {
        state = emptyState()
        resetScenariosState(scenariosState, 'all')
      } else {
        resetScenariosState(scenariosState, caseName)
      }
    },
    close: () => Promise.all([
      new Promise<void>(resolve => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
      new Promise<void>(resolve => {
        frameServer.closeAllConnections()
        frameServer.close(() => resolve())
      }),
    ]).then(() => undefined),
  }
}

export const LAB_EXPORT_BODY = EXPORT_BODY
