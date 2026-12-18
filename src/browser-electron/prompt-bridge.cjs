/**
 * Electron 不把 window.prompt 交给 CDP。这里用本机回环把提问框接成
 * Page.javascriptDialogOpening / Page.handleJavaScriptDialog，不自动接受。
 * 只服务宿主自己的标签。正文用 text/plain，避免同步 XHR 先发预检。
 */

const http = require('node:http')

function createPromptBridge(send) {
  /** @type {Map<string, { res: import('node:http').ServerResponse, timer: NodeJS.Timeout, defaultText: string }>} */
  const waits = new Map()
  /** @type {Map<string, () => string>} */
  const urls = new Map()
  let ready
  const starting = new Promise(resolve => { ready = resolve })
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }
    if (req.method !== 'POST' || req.url !== '/prompt') {
      res.writeHead(404)
      res.end()
      return
    }
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > 8_000) req.destroy()
      else chunks.push(chunk)
    })
    req.on('end', () => {
      let body = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        res.writeHead(400)
        res.end()
        return
      }
      const tabId = typeof body.tabId === 'string' ? body.tabId : ''
      const urlOf = urls.get(tabId)
      if (tabId === '' || urlOf === undefined) {
        res.writeHead(404)
        res.end('{}')
        return
      }
      const previous = waits.get(tabId)
      if (previous !== undefined) {
        clearTimeout(previous.timer)
        waits.delete(tabId)
        previous.res.end(JSON.stringify({ accept: false, text: '' }))
      }
      const message = typeof body.message === 'string' ? body.message.slice(0, 240) : ''
      const defaultText = typeof body.defaultText === 'string' ? body.defaultText.slice(0, 2_000) : ''
      const timer = setTimeout(() => {
        if (waits.get(tabId)?.timer !== timer) return
        waits.delete(tabId)
        send({ type: 'event', tabId, method: 'Page.javascriptDialogClosed', params: { result: false } })
        res.end(JSON.stringify({ accept: false, text: '' }))
      }, 60_000)
      waits.set(tabId, { res, timer, defaultText })
      let url = ''
      try { url = String(urlOf() ?? '').slice(0, 500) } catch { url = '' }
      send({
        type: 'event',
        tabId,
        method: 'Page.javascriptDialogOpening',
        params: { type: 'prompt', message, url, defaultPrompt: defaultText },
      })
    })
  })
  server.listen(0, '127.0.0.1', () => ready())

  function port() {
    const address = server.address()
    return typeof address === 'object' && address !== null ? address.port : 0
  }

  return {
    async install(sendCommand, tabId, urlOf) {
      urls.set(tabId, urlOf)
      await starting
      const endpoint = `http://127.0.0.1:${port()}/prompt`
      const expression = `(() => {`
        + ` if (window.__dshPromptBridge === ${JSON.stringify(tabId)}) return;`
        + ` window.__dshPromptBridge = ${JSON.stringify(tabId)};`
        + ' window.prompt = function (message, defaultText) {'
        + ' try {'
        + ' var xhr = new XMLHttpRequest();'
        + ` xhr.open("POST", ${JSON.stringify(endpoint)}, false);`
        + ' xhr.setRequestHeader("Content-Type", "text/plain");'
        + ` xhr.send(JSON.stringify({ tabId: ${JSON.stringify(tabId)}, message: String(message == null ? "" : message), defaultText: String(defaultText == null ? "" : defaultText) }));`
        + ' if (xhr.status !== 200) return null;'
        + ' var body = JSON.parse(xhr.responseText || "{}");'
        + ' return body.accept === true ? String(body.text == null ? "" : body.text) : null;'
        + ' } catch (error) { return null; }'
        + ' }; })()'
      try { await sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: expression }) } catch { /* 下一份文档可能装不上，当前文档仍靠 evaluate */ }
      try { await sendCommand('Runtime.evaluate', { expression, returnByValue: true }) } catch { /* 页面还没出来时下一次导航会再装 */ }
    },
    answer(tabId, params) {
      const pending = waits.get(tabId)
      if (pending === undefined) return false
      waits.delete(tabId)
      clearTimeout(pending.timer)
      const accept = params?.accept === true
      const text = typeof params?.promptText === 'string' ? params.promptText.slice(0, 2_000) : pending.defaultText
      send({
        type: 'event',
        tabId,
        method: 'Page.javascriptDialogClosed',
        params: { result: accept, userInput: accept ? text : '' },
      })
      pending.res.end(JSON.stringify({ accept, text: accept ? text : '' }))
      return true
    },
    cancel(tabId) {
      urls.delete(tabId)
      const pending = waits.get(tabId)
      if (pending === undefined) return
      waits.delete(tabId)
      clearTimeout(pending.timer)
      send({ type: 'event', tabId, method: 'Page.javascriptDialogClosed', params: { result: false } })
      pending.res.end(JSON.stringify({ accept: false, text: '' }))
    },
    close() {
      server.close()
    },
  }
}

module.exports = { createPromptBridge }
