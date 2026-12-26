---
name: verify-window-input-queue
description: "检查一个窗口的输入权：最多一张票能通过投递门，失效票不能再派发，人工占前台时不发新票，blocked 不能靠重连解开。改 window-input-queue、host 里的输入票，或并发网页操作的调度时使用。"
---

# 窗口输入权

一个窗口在下面这些操作的任意顺序里，最多只有一张票能通过 `verifyTicket`。已经不能派发的票不会再变成能派发。人工占着前台时不会发出新票。窗口进入 `blocked` 之后，只说重连了不能把窗口交给下一张票。

打破它的伤害：两张票一起派发，点击会进别人的页面；`blocked` 被提前解开时，还没结束的按下会落在已经交给下一个人或人工的页面上。

## 改这些地方时重跑

- `src/browser-electron/window-input-queue.cjs` 的 `WindowInputQueue`
- `src/browser-electron/host.cjs` 的 `finishBlockedInput`，以及 `handle` 里 `cdp` 分支对 `verifyTicket`、`noteDispatched`、`noteSettled` 的配对

## 怎么跑

```
node scripts/verify/check-window-input-queue.mjs
```

`pnpm check:window-input` 是同一条命令。exit 0 是通过。exit 1 时，stderr 里的步骤就是打破性质的调用顺序，按这个顺序在 `WindowInputQueue` 上重放。不要把性质改弱来让它通过。不要改产品代码，除非用户要求修。

这条命令直接 `new WindowInputQueue`，不启动 Electron，也不证明 Chromium 收到了点击。

## 模型

`formal/window-input-queue/WindowInputQueue.tla` 和同目录的 `WindowInputQueue.cfg`。`WindowInputQueue.view.mjs` 是给人看的状态名。

要看最短反例，或通过时的状态图，先读 `/statechart`，再把这份 spec 交给它。不要把 `/statechart` 的命令、参数或本机路径抄进这个技能或检查脚本。

模型上的反例先按同样顺序在真实的 `WindowInputQueue` 上重放。真实类没有这个行为，就先改模型，不要改产品代码。

上次核对：TLC 1.7.4 走到 160 个状态、920 步。`QueueSound`、`BlockedSealed` 和 deadlock 都成立。图有 6 个状态、15 条箭头。停在同一个框里的步骤没有画出来，包括：只说重连、窗口里已经有票时的候补超时或取消、释放后立刻唤醒下一张所以框还是「已拿到票」、人工占住或放开一张已经在手里的票、已经堵住时再接管。

## 和代码对齐的提交

`2a50a6e74b9b01f1df3ca826a627053bdd422568`

这次核对过的实现：

- `acquire`、`startNext`、`release`、`cancel`、`verifyTicket`、`noteDispatched`、`noteSettled`
- `bumpControlEpoch`、`bumpWindowEpoch`、`resolveBlocked`、`confirmEndpointDestroyed`
- `enqueueWindowWrite`、`runWindowWrite`、`blockCurrent`
- `finishBlockedInput` 在 `noteDispatched` 之后立刻 `blockCurrent`，这两行之间没有 `await`
- `handle` 的 `cdp` 分支只有 `verifyTicket` 返回 `ok` 才调用 `noteDispatched`

只有确认模型和检查脚本仍然描述新提交里的这些函数，才把上面的提交号往前移。

## 边界

脚本的搜索范围：

- 两个请求，每个 `requestId` 只申请一次
- 控制代次取 0、1、2
- 窗口代次取 0、1
- 每张票最多一次 `mousePressed`
- 定时器由脚本接管，只触发还没被 `clearTimeout` 的回调
- 带票的 agent 窗口写只覆盖「马上执行」和「入队后立刻取消」
- `begin-finish` 把宿主那两行同步调用当成一步

没有覆盖：

- 无票窗口写（人工选择、截图可见性）和 `selectEpoch`
- 同一次按下回包之后的第二次按下。模型里 `finishing` 仍允许再派发，因为 `verifyTicket` 对这个阶段返回 `ok`；脚本没有把第二次按下展开
- Node 已经把超时回调从定时器堆取出之后，`clearTimeout` 挡不住的那次竞态
- 真实 Chromium 有没有收到输入

## 曾经抓住的破坏

去掉 `verifyTicket` 里 `current.stage === BLOCKED` 时返回 `blocked` 的那一行后，检查失败：

1. 申请 a
2. 派发按下
3. 取消 a

失败句是「blocked 的当前票没有被投递门拒绝」。这行已经改回。完整检查再次通过：4440 个不同状态，37251 条路径。

## 改完之后

这次改动如果是有意改变上面的行为，就更新 `.tla` 和检查脚本里对应的动作，用真实类重放，通过后再移动同步提交。不是有意的，就留下失败步骤。

代码已经往前走、但这份验证没有重跑时，用 `/maintain-formal-verification-skill` 把它拉回来。

## 下一块

无票窗口写和人工选择代次还没证。它们决定最新的人工选择会不会被迟到的自动展示盖掉。
