#!/usr/bin/env node
if (process.env.WEBOPS_MCP_DEV_RELOAD === '1') {
  const { runDevReloadMcp } = await import('./webops-mcp-dev-reload.mjs')
  await runDevReloadMcp()
} else {
  const { runMcp } = await import('../peripheral/lib/mcp.js')
  await runMcp()
}
