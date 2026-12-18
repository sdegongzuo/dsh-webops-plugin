/**
 * 宿主在把命令交给 Chromium 之前复核的写方法。
 * Runtime.evaluate 同时服务只读观察和 execute，不能在这里按方法名一律当成写。
 */

const HUMAN_WRITE_METHODS = [
  'Page.navigate',
  'Page.reload',
  'Page.handleJavaScriptDialog',
  'DOM.setFileInputFiles',
]

function humanBlocksCommand(holder, method) {
  if (holder !== 'human') return false
  if (typeof method !== 'string') return false
  return method.startsWith('Input.') || HUMAN_WRITE_METHODS.includes(method)
}

/** 点选等待期间，页面写操作不发出。Runtime.evaluate 仍留给只读探测。 */
function pickBlocksCommand(method) {
  if (typeof method !== 'string') return false
  return method.startsWith('Input.') || HUMAN_WRITE_METHODS.includes(method)
}

module.exports = { HUMAN_WRITE_METHODS, humanBlocksCommand, pickBlocksCommand }
