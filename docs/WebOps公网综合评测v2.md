# WebOps 公网综合评测 v2

本入口固定使用 v2。按 [通用流程](WebOps公网评测.md) 执行，将选题命令中的 `$suite` 固定为 `'v2'`。

- 仅向被测模型发送 [原题](public-eval/v2/prompt.txt)，可用 `node scripts/eval/public-eval.mjs v2` 导出。
- 评测方使用 [参考真值与业务判分](public-eval/v2/scoring.md) 和 [自动交付检查](public-eval/v2/checks.json)。
- `pnpm audit:webops-eval -- --public-v2 --session <主会话ID> --out <目录>` 继续可用。

## 复验步骤

见 [本地回归与验修](WebOps公网评测.md#复验步骤)。
