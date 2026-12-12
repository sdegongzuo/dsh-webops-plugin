# 2026-12-12：browser-electron 单测 2 例失败（socket 脚手架竞态）定位与修复

状态：已结束（已修复，单文件与整串均通过）。对象：`src/browser-electron/index.test.ts` 的 `ElectronWindowBridge（socket 级回包解析）` 分组；基线 `main` 提交 `456da5d`。

## 1. 现象

整串行套件 60 文件 1,488 通过 / 2 失败，两处失败都落在同一分组：

- `dispose 收到确认后等待 Electron 真实退出，不立即 kill 子进程`
- `宿主确认后超过退出时限会 kill 并向调用方报错`

单跑该文件同样失败（与并行无关），连续 3 次全部复现，属确定性缺陷而非 flaky：

```text
TypeError: Cannot read properties of undefined (reading 'setEncoding')
 ❯ src/browser-electron/index.test.ts:409:22   serverSocket.setEncoding('utf8')
```

`serverSocket` 是 `let serverSocket!: NetSocket`，断言让 TS 认为它已赋值，运行时仍是 `undefined`。

## 2. 根因

`socketPair()` 只等 client 侧 `'connect'` 就返回，而本机 Node（v26.13.1）上 server 侧 `'connection'` 回调晚于它触发。最小复现（临时脚本，跑完即弃）：

```js
const server = createServer(s => { serverSocket = s })
await new Promise(r => server.listen(0, '127.0.0.1', r))
const client = connect({ port: server.address().port, host: '127.0.0.1' })
await new Promise(r => client.once('connect', r))
console.log('after connect, serverSocket =', serverSocket)   // undefined
await new Promise(r => setTimeout(r, 20))
console.log('after 20ms, serverSocket =', serverSocket)      // set
```

即 client 的 `'connect'` 已触发、server 侧仍未 accept。

因此 `socketPair(socket => { serverSocket = socket })` 的赋值在用例同步代码读它之后才发生。原注释只提醒「handler 要在连接前挂到 createServer」，没覆盖「accept 完成前不能返回」这半边。

## 3. 修复

`socketPair()` 内部先建一个 `acceptedSocket` Promise，在 `createServer` 回调里 resolve，再连同 `server` / `client` 一起返回 `serverSocket`；两个用例改为直接解构，删掉 `let serverSocket!` 与空壳回调。行为契约不变（回包 handler 仍在连接前就位），只补上等待 accept。

## 4. 验证

| 项 | 命令 | 结果 |
|---|---|---|
| 单文件 | `npx vitest run src/browser-electron/index.test.ts` | 76 passed (76)，连跑 5 次均绿 |
| 整串 | `npx vitest run` | PASS (1490) FAIL (0) |
| 类型检查 | `npx tsc --noEmit` | No errors found |

顺带消失的告警：`宿主确认后超过退出时限…` 曾报「`expect(actual).rejects.toThrow(expected)` was not awaited」，即上一行测试提前抛错、留下悬挂断言；修复后该 stderr 不再出现。

## 5. 限制与后续

- 只在本机 Node v26.13.1 上验证；未在 CI 的 Node 版本上复跑，但根因是事件顺序而非版本特性，修复方向与之无关。
- 仅动测试脚手架，未改 `src/browser-electron` 生产代码，无需打包态回归。
- `src/loopback.ts:124` 也有 `socket.once('connect', …)`，但它是纯 client 侧、不依赖 server accept，不受影响。
