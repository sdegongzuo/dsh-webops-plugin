/** 比对出厂运行时清单；只放行明确登记的运行期可变文件，其余差异一律失败。 */
export const CUA_WINDOWS_RUNTIME_LOG = 'node_modules/@deepseek-ai/dsh-cua-windows/native/bin/win-x64/dsh-cua-windows.log'

export function compareRuntimeInventory(expectedFiles, actualFiles, mutablePaths = []) {
  const expected = new Map(expectedFiles.map(file => [file.path, file]))
  const actual = new Map(actualFiles.map(file => [file.path, file]))
  const mutable = new Set(mutablePaths)
  const missing = [...expected.keys()].filter(path => !actual.has(path)).sort()
  const changed = expectedFiles.filter(file => {
    const found = actual.get(file.path)
    return found !== undefined && (found.sha256 !== file.sha256 || found.bytes !== file.bytes)
  }).map(file => file.path).sort()
  const extra = [...actual.keys()].filter(path => !expected.has(path)).sort()
  const knownMutable = extra.filter(path => mutable.has(path))
  const unexpected = extra.filter(path => !mutable.has(path))
  return { missing, changed, extra, knownMutable, unexpected }
}

export function assertRuntimeInventory(expectedFiles, actualFiles, mutablePaths = []) {
  const result = compareRuntimeInventory(expectedFiles, actualFiles, mutablePaths)
  if (result.missing.length || result.changed.length || result.unexpected.length) {
    // `unexpected` 只可能是「盘上多了清单里没有的文件」。已知的运行期可变文件已在 mutablePaths
    // 里放行，剩下的就是真异常；但 CUA helper 的日志路径是上游写死的，万一上游换了目录，
    // 白名单会静默失效 —— 那种情况看起来像包坏，实际是判据过期。所以额外点一句，
    // 别让人对着一条 CUA 日志去怀疑解压。
    const details = [
      `missing=${result.missing.join(',') || '-'}`,
      `changed=${result.changed.join(',') || '-'}`,
      `unexpected=${result.unexpected.join(',') || '-'}`,
    ].join('; ')
    const onlyExtra = result.unexpected.length > 0 && result.missing.length === 0 && result.changed.length === 0
    const hint = onlyExtra
      ? '\n  hint: 只有额外文件时，先确认它们是不是运行期生成物'
        + '（CUA helper 会在自身目录写 dsh-cua-windows.log）；'
        + '上游改过日志路径就把新路径登记进 CUA_WINDOWS_RUNTIME_LOG。'
      : ''
    throw new Error(`desktop runtime: integrity verification failed (${details})${hint}`)
  }
  return result
}