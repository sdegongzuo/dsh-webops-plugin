const http = require('node:http')

function createPromptBridge(send) {
  const waits = new Map()
  const tabs = new Map()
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
      const tab = tabs.get(tabId)
      if (tabId === '' || tab === undefined) {
        res.writeHead(404)
        res.end('{}')
        return
      }
      let bridgeActive = true
      try { bridgeActive = tab.shouldBridge() !== false } catch { bridgeActive = true }
      if (!bridgeActive) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ passthrough: true }))
        return
      }
      const previous = waits.get(tabId)
      if (previous !== undefined) {
        clearTimeout(previous.timer)
        waits.delete(tabId)
        previous.res.end(JSON.stringify({ accept: false, text: '' }))
      }
      const rawType = typeof body.type === 'string' ? body.type : 'prompt'
      const type = rawType === 'alert' || rawType === 'confirm' || rawType === 'prompt' ? rawType : 'prompt'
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
      try { url = String(tab.urlOf() ?? '').slice(0, 500) } catch { url = '' }
      send({
        type: 'event',
        tabId,
        method: 'Page.javascriptDialogOpening',
        params: { type, message, url, defaultPrompt: defaultText },
      })
    })
  })
  server.listen(0, '127.0.0.1', () => ready())

  function port() {
    const address = server.address()
    return typeof address === 'object' && address !== null ? address.port : 0
  }

  return {
    async install(sendCommand, tabId, urlOf, shouldBridge = () => true) {
      tabs.set(tabId, { urlOf, shouldBridge })
      await starting
      const endpoint = `http://127.0.0.1:${port()}/prompt`
      const expression = `(() => {`
        + ` if (window.__dshPromptBridge === ${JSON.stringify(tabId)}) return;`
        + ` window.__dshPromptBridge = ${JSON.stringify(tabId)};`
        + ' var origAlert = window.alert, origConfirm = window.confirm, origPrompt = window.prompt;'
        + ' function bridgeDialog(type, message, defaultText) {'
        + '   try {'
        + '     var xhr = new XMLHttpRequest();'
        + `     xhr.open("POST", ${JSON.stringify(endpoint)}, false);`
        + '     xhr.setRequestHeader("Content-Type", "text/plain");'
        + `     xhr.send(JSON.stringify({ tabId: ${JSON.stringify(tabId)}, type: type, message: String(message == null ? "" : message), defaultText: String(defaultText == null ? "" : defaultText) }));`
        + '     if (xhr.status !== 200) return { passthrough: true };'
        + '     return JSON.parse(xhr.responseText || "{}");'
        + '   } catch (error) { return { passthrough: true }; }'
        + ' }'
        + ' window.alert = function (message) {'
        + '   var r = bridgeDialog("alert", message, "");'
        + '   if (r && r.passthrough && typeof origAlert === "function") origAlert.call(window, message);'
        + ' };'
        + ' window.confirm = function (message) {'
        + '   var r = bridgeDialog("confirm", message, "");'
        + '   if (r && r.passthrough && typeof origConfirm === "function") return origConfirm.call(window, message);'
        + '   return Boolean(r && r.accept === true);'
        + ' };'
        + ' window.prompt = function (message, defaultText) {'
        + '   var r = bridgeDialog("prompt", message, defaultText);'
        + '   if (r && r.passthrough && typeof origPrompt === "function") return origPrompt.call(window, message, defaultText);'
        + '   return r && r.accept === true ? String(r.text == null ? "" : r.text) : null;'
        + ' }; })()'
      try { await sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: expression }) } catch {  }
      try { await sendCommand('Runtime.evaluate', { expression, returnByValue: true }) } catch {  }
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
    hasPending(tabId) {
      return waits.has(tabId)
    },
    cancel(tabId) {
      tabs.delete(tabId)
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
