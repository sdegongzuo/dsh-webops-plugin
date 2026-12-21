// 不要只认 127.0.0.1：有的企业策略只放通 localhost，或反过来只认字面 IP；候选按顺序尝试。
export const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost']

export async function fetchLoopback(port, path, init = undefined) {
  let lastError = new Error(`no loopback host to try for port ${String(port)}`)
  for (const host of LOOPBACK_HOSTS) {
    try {
      return await fetch(`http://${host}:${String(port)}${path}`, init)
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(
    `连不上本机 ${String(port)} 端口（试过 ${LOOPBACK_HOSTS.join('、')}）：${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
    { cause: lastError },
  )
}
