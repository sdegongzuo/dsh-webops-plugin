const { app, BrowserWindow } = require('electron')
const { createServer } = require('node:http')

const FIXTURE = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>input probe v3</title></head>
<body>
  <h1>输入探针 v3</h1>
  <button id="submit" type="button" style="width:200px;height:60px">提交</button>
  <input id="text" type="text" style="width:200px;height:30px" />
  <script>
    window.__clicks = 0
    window.__keys = []
    window.__ups = []
    window.__mods = []
    window.__text = []
    document.getElementById('submit').addEventListener('click', () => { window.__clicks += 1 })
    document.addEventListener('keydown', e => {
      window.__keys.push(e.key)
      if (e.ctrlKey || e.altKey || e.metaKey) window.__mods.push(e.key)
    })
    document.addEventListener('keyup', e => window.__ups.push(e.key))
    document.addEventListener('input', e => window.__text.push(e.target.value))
  </script>
</body></html>`

const results = []
function check(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} —— ${detail}`)
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function settle(read) {
  let previous = await read()
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await delay(60)
    const current = await read()
    if (current === previous) return current
    previous = current
  }
  return previous
}

let holder = 'agent'
const diag = []

async function main() {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(FIXTURE)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/`

  const win = new BrowserWindow({
    width: 700,
    height: 520,
    show: true,
    webPreferences: { backgroundThrottling: false },
  })
  await win.loadURL(url)

  win.setAlwaysOnTop(true)
  app.focus({ steal: true })
  win.moveTop()
  win.focus()
  win.webContents.focus()
  await win.webContents.executeJavaScript('window.focus(); document.body.focus(); true').catch(() => undefined)
  for (let attempt = 0; attempt < 30 && !win.isFocused(); attempt += 1) {
    app.focus({ steal: true })
    win.focus()
    win.webContents.focus()
    await delay(100)
  }
  console.log(`[环境] window focused=${String(win.isFocused())} visible=${String(win.isVisible())} `
    + `alwaysOnTop=${String(win.isAlwaysOnTop())} / webContents focused=${String(win.webContents.isFocused())}`)
  if (!win.isFocused()) {
    console.error('\n前置失败：窗口拿不到键盘焦点 —— `sendInputEvent` 不会生效，后面所有判据都不可信。')
    console.error('把桌面切到这个窗口（或关掉正在抢前台的程序）再跑一次。')
    app.exit(1)
  }

  let swallowCalls = 0
  win.webContents.on('before-input-event', (event, input) => {
    diag.push({ type: input.type, key: String(input.key), ctrl: input.control === true, holder })
    if (holder !== 'agent') return
    if (input.control || input.alt || input.meta) return
    if (input.type !== 'keyDown' && input.type !== 'char') return
    swallowCalls += 1
    event.preventDefault()
  })

  const core = win.webContents.debugger
  core.attach('1.3')
  await core.sendCommand('Runtime.enable')
  const evaluate = async expression =>
    (await core.sendCommand('Runtime.evaluate', { expression, returnByValue: true })).result?.value

  const box = await evaluate(`(() => {
    const r = document.getElementById('submit').getBoundingClientRect()
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
  })()`)
  const clicks = () => evaluate('window.__clicks')
  const keys = () => evaluate('window.__keys.length')
  const ups = () => evaluate('window.__ups.length')
  const mods = () => evaluate('window.__mods.length')
  const texts = () => evaluate('window.__text.length')

  const wc = win.webContents
  const humanKey = (modifiers = []) => {
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'B', modifiers })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'B', modifiers })
  }
  const humanClick = () => {
    wc.sendInputEvent({ type: 'mouseDown', x: box.x, y: box.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: box.x, y: box.y, button: 'left', clickCount: 1 })
  }

  const cdpKey = async (down, up) => {
    const keysBefore = await settle(keys)
    const upsBefore = await settle(ups)
    const diagBefore = diag.length
    await core.sendCommand('Input.dispatchKeyEvent', down)
    await core.sendCommand('Input.dispatchKeyEvent', up)
    const keysAfter = await settle(keys)
    const upsAfter = await settle(ups)
    await delay(150)
    return { pageKeys: keysAfter - keysBefore, pageUps: upsAfter - upsBefore, hookHits: diag.slice(diagBefore) }
  }

  holder = 'human'
  const k0 = await settle(keys)
  humanKey()
  const k1 = await settle(keys)
  check('基线① human 期间人工键盘照常落地', k1 === k0 + 1, `__keys ${k0} → ${k1}（应 +1）`)

  const c0 = await settle(clicks)
  humanClick()
  const c1 = await settle(clicks)
  check('基线② human 期间人工鼠标照常落地', c1 === c0 + 1, `__clicks ${c0} → ${c1}（应 +1）`)

  holder = 'agent'
  const before = await settle(keys)
  humanKey()
  const after = await settle(keys)
  check('① agent 期间人工裸键被吞（A 档的核心）', after === before, `__keys=${after}（应仍是 ${before}）`)

  const modsBefore = await settle(mods)
  humanKey(['control'])
  const modsAfter = await settle(mods)
  check('② agent 期间带 Ctrl 的组合放行（人不会被关在页面里）', modsAfter === modsBefore + 1,
    `__mods ${modsBefore} → ${modsAfter}（应 +1）`)

  const withText = await cdpKey(
    { type: 'keyDown', text: 'b', key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66, nativeVirtualKeyCode: 66 },
    { type: 'keyUp', key: 'b', code: 'KeyB', windowsVirtualKeyCode: 66, nativeVirtualKeyCode: 66 },
  )
  const namedKey = await cdpKey(
    { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 },
    { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 },
  )
  const rawDown = await cdpKey(
    { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
    { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
  )

  const describe = (probe) => `hook 触发 ${probe.hookHits.length} 次`
    + `（${probe.hookHits.map(h => h.type).join(',') || '无'}）/ 页面收到 keydown ${probe.pageKeys} 个 / keyup ${probe.pageUps} 个`

  check('③a agent 期间 CDP keyDown(text) 的键盘完整落地（含 keyup，webpage_press 的两条腿）',
    withText.pageKeys >= 1 && withText.pageUps >= 1, describe(withText))
  check('③b agent 期间 CDP keyDown(命名键) 的键盘完整落地',
    namedKey.pageKeys >= 1 && namedKey.pageUps >= 1, describe(namedKey))
  console.log(`（已知边界）③c CDP rawKeyDown：${describe(rawDown)} —— 报成 keyDown 无法区分，`
    + '当前不可达（execute 拒绝 Input.*），放开白名单即成真缺陷')

  console.log('\n—— 三个 CDP 变体的 hook 流水 ——')
  for (const [label, probe] of [['keyDown+text', withText], ['keyDown(命名键)', namedKey], ['rawKeyDown', rawDown]]) {
    console.log(`  ${label}: ${probe.hookHits.map(h => `${h.type}/${h.key}`).join(' , ') || '（一次都没触发）'}`)
  }

  const textBefore = await settle(texts)
  await core.sendCommand('Runtime.evaluate', { expression: "document.getElementById('text').focus()" })
  await core.sendCommand('Input.insertText', { text: 'abc' })
  const textAfter = await settle(texts)
  check('④ agent 期间 CDP insertText 照常落地', textAfter === textBefore + 1,
    `__text ${textBefore} → ${textAfter}（应 +1）`)

  const clickBefore = await settle(clicks)
  humanClick()
  const clickAfter = await settle(clicks)
  check('⑤ 已知边界：agent 期间人工鼠标仍会落地（J4 因此改窄为「唯键盘」）',
    clickAfter === clickBefore + 1, `__clicks ${clickBefore} → ${clickAfter}（+1 = 吞不掉）`)

  console.log(`\n（参考）holder='agent' 期间 preventDefault 共被调用 ${swallowCalls} 次`)

  core.detach()
  win.destroy()
  server.close()

  const failed = results.filter(entry => !entry.ok)
  console.log(`\n合计 ${results.length} 项，未达标 ${failed.length} 项`)
  app.exit(failed.length === 0 ? 0 : 1)
}

app.whenReady().then(main).catch(error => {
  console.error('探针自己跑崩了：', error)
  app.exit(1)
})
