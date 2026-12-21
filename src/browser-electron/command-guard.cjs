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

function pickBlocksCommand(method) {
  if (typeof method !== 'string') return false
  return method.startsWith('Input.') || HUMAN_WRITE_METHODS.includes(method)
}

module.exports = { HUMAN_WRITE_METHODS, humanBlocksCommand, pickBlocksCommand }
