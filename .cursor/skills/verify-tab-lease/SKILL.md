---
name: verify-tab-lease
description: "检查标签占用和同标签排队：一个标签不能有两个主人，失去归属或换代后的调用不能再派发，取消排队不能卡住后继，关闭和在途调用不能互相拆账。改 lease、tab-call-queue 或 withLease 时使用。"
---

# 标签占用与同标签排队

一个标签在 claim、release、handoff、close、取消和延迟完成的交错里，同时只归一个 owner。排队中的调用在拿到执行权之后如果代次或主人已经变了，就不得再调用 provider。取消一个还没派发的调用不能让后继永远等下去。关闭流程开始之后，新的页面调用不能再派发，`forget` 也不能摘掉别人刚领走的占用。

打破它的伤害：旧调用打进新主人的页面，或者关闭把新的占用一起删掉。家族移交码到期若通知两次，ref 纪元会被多作废一次。

## 改这些地方时重跑

- `src/browser/lease.ts` 的 `beginCall`、`endCall`、`release`、`handoff`、`claim`、`forget`、`beginClose`、`finishClose`、`abortClose`、`expire`
- `src/browser/tab-call-queue.ts`
- `src/browser/index.ts` 的 `withLease`、`close`、`tabs` 里的 close

## 怎么跑

```
pnpm check:tab-lease
pnpm check:tab-lease:deep
pnpm check:tab-lease:mutations
```

退出码 0 表示：契约场景、穷尽搜索和随机游走没有失败，注入的 8 个变异全部被检出。退出码 1 时，JSON 里的 `unknown` 是失败，`missedMutations` 是注入错误后没有被抓住的变异。不要把性质改弱来换退出码 0。不要改产品代码，除非用户要求修。

这条命令直接构造 `BrowserRuntime` 和 `TabLeaseRegistry`，不启动 Electron，也不证明页面收到了命令。

## 模型和契约

`formal/tab-lease-concurrency/model.mjs` 是对照用的状态机。`formal/tab-lease-concurrency/契约.md` 写哪些句子是文档原文，哪些是由互斥意图推出来的。

模型上不成立、真实类上成立的行为，先改模型。真实类打破契约时，留下失败步骤。

## 和代码对齐的提交

`ead333109987934c20dc6de1bbe780caadd79b19`（含 `4ad6c63` 的关闭与移交修复）

这次核对过的实现：

- `withLease`：先 `beginCall`，再 `tabCalls.acquire`，出队后 `assertHeld`，`finally` 里先放开队列再 `endCall`；`execute` 在 `run` 内还会再核对一次归属并生成 `leaseGeneration`
- `close` 与 `tabs close`：`beginClose` 标 `closing`、等待 provider、成功后 `finishClose`、失败 `abortClose`；关闭期间拒绝新调用与家族的 release / handoff / claim
- `TabCallQueue.acquire` 在取消时放开自己的 `finished`，后继仍等前任
- `endCall` 在 generation 不一致时整段返回
- `expire` 的空闲回收跳过关闭中的家族，移交过期循环跳过已非 `handoff` 或家族有关闭中成员的记录

只有确认模型和检查脚本仍然描述这些函数，才把上面的提交号往前移。

## 边界

快速检查：

- 租约搜索深度 4，两个 owner，指纹含 generation
- 浏览器搜索深度 3，一个标签，每条路径最多两次执行，状态上限 80
- 随机 8 条，种子 `20261218`，每条最多 6 步
- 8 个内存变异，每个在子进程里改原型，不改源码

深度检查把租约深度放到 7、浏览器深度放到 6（两个标签，每条路径最多三次执行）、随机放到 200 条。2026-12-20 在含 `4ad6c63` 的主干上：快速检查租约 69 状态 / 浏览器 35 状态（检查 65 条序列）；深度检查租约在 1389 个状态时队列排空、浏览器在 4147 个状态时队列排空（检查 16101 条序列）。调度点在 provider 的 execute / close 停住处。`withLease` 从 `beginCall` 到 provider 第一次 await 之间没有插入点。

没有覆盖：

- 真实 Chromium 或 Electron 的调度
- 宿主是否会在同一次对话里重叠两次工具调用
- `activate` / `list`
- 窗口输入票

## 已修复的缺陷（4ad6c63）

关闭与页面调用重叠：关闭期间新调用被拒绝，关闭完成只摘同 owner、同代次且仍在关闭的记录。

家族移交重复回收：移交过期循环跳过已非 `handoff` 的条目，父子各只作废一次。

这两个序列已由修复守住，检查器现在要求 0 失败；以后改回旧行为会以退出码 1 报出来。同一 targetId 再次登记后的旧调用派发，只在检查器迫使 provider 复用 id 时出现；Electron 当前的 `t${++sequence}` 不会复用。
