<!-- sharp-wish: verifying -->
# webpage_execute v1.1
基线 d2f8278，需求见下载目录同名 md 第 2–8 节。P2.5 属后续。
- AC0 严格 CSP、行列、进度、类型规范化和 mint 防复用。单测及双 provider 实测。
- AC1 分级、缓存离线计算、导出及 frame 隔离。核对租约、文件和大数据。
- AC2 SDK、Worker、接管、审计与教学。验证第 8.2 节指标。
- C 保留宿主隔离和前台队列。R 旧 ref、日志、分页与错误定位可用。
- 风险审查：当前包装器依赖动态编译，直接嵌入须防止函数体提前闭合，检查包装偏移。缓存归工具层，ref 归 provider。Worker 不可传宿主引用，接管须覆盖挂起操作。逐项反例复审后再交付。
## 2026-12-20 验证
- AC0 新测试先红两项。改为宿主预编译后，真实 Chrome 15 例含行列、旧 ref、同进程 frame_id 及列表节点复用拒点。无稳定标识时角色或文本任一变化即拒绝，优先满足 §8.2 的同角色换文案反例。
- AC1 Chrome 与 Electron 执行严格 CSP 的开放 Shadow DOM 查询，读取 100k+ JSON 缓存、1,200,000 字节文件与跨站子框架 ref，释放租约核对文件消失。缓存查询单测核对浏览器调用计数未增加。o200k_base 估算旧/新工具名、描述、参数为 143/186 tokens。1300 行样本 103277 字符，完整 JSON 49005 tokens，摘要与 data.filter(x=>x.price>1298) 三条结果 305 tokens。未计协议包装，不代表目标模型实测。
- AC2 双 provider 真实脚本单次调用 15 个 RPC，3 次 snapshot、6 次 query、5 次点击、1 次 saveArtifact，逐页展开，导出 JSON 和 CSV。接管在 setHolder 入口注入通知，挂起 wait 后没有 click，末轮 64/69 ms，未点击桌面按钮。日志 D:/Temp/webops-execute-probe/webops-audit/2026-12-20.jsonl，Electron 44.11.5 独立探测 probe.json。pnpm typecheck、pnpm build、启用双 provider 的 pnpm exec vitest run 共 76 文件 1547 项通过。
- 限制：Network.requestWillBeSent 只能事后发现跨源写，仓库禁止 Fetch.enable。页面执行上下文彻底销毁后不能从信封取回进度。真实模型重试、修复率与线上短脚本分布没有采样。未部署到桌面实例。下一步复核独立审查结果。
