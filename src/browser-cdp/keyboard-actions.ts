/** 键盘按键与修饰键组合的 CDP 派发逻辑（从 provider.ts 拆出以保持职责边界与文件规模）。 */

import type { BrowserKeyModifier } from '../browser/types.ts'
import type { CdpConnection } from './protocol.ts'
import {
  type KeyModifierSpec,
  commandForShortcut,
  describeKey,
  normalizeModifiers,
} from './provider-helpers.ts'

/** 派发单键或带修饰键组合的真实 CDP 键盘事件；无修饰键保持两次派发，异常时逆序抬起已按下修饰键。 */
export async function dispatchKeyPress(
  connection: CdpConnection,
  key: string,
  modifiers: readonly BrowserKeyModifier[] | undefined,
  options: { signal?: AbortSignal | undefined; timeoutMs: number },
  assertInputNotRevoked: () => void,
): Promise<void> {
  const keyInfo = describeKey(key)
  const { list: modList, mask: modMask } = normalizeModifiers(modifiers)
  const baseKeyPayload = {
    key: keyInfo.key,
    code: keyInfo.code,
    windowsVirtualKeyCode: keyInfo.virtualKeyCode,
    nativeVirtualKeyCode: keyInfo.virtualKeyCode,
  }
  if (modList.length === 0) {
    assertInputNotRevoked()
    await connection.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      ...baseKeyPayload,
      ...keyInfo.text !== undefined ? { text: keyInfo.text } : {},
    }, options)
    assertInputNotRevoked()
    await connection.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      ...baseKeyPayload,
    }, options)
    return
  }

  const modNames = modList.map(m => m.modifier)
  const hasNonShift = modNames.some(m => m === 'Control' || m === 'Meta' || m === 'Alt')
  const commands = commandForShortcut(key, modNames)
  const pressed: KeyModifierSpec[] = []
  let activeMask = 0
  try {
    for (const mod of modList) {
      assertInputNotRevoked()
      activeMask |= mod.bit
      await connection.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: mod.key,
        code: mod.code,
        windowsVirtualKeyCode: mod.virtualKeyCode,
        nativeVirtualKeyCode: mod.virtualKeyCode,
        modifiers: activeMask,
      }, options)
      pressed.push(mod)
    }
    assertInputNotRevoked()
    await connection.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      ...baseKeyPayload,
      modifiers: modMask,
      ...!hasNonShift && keyInfo.text !== undefined ? { text: keyInfo.text } : {},
      ...commands !== undefined ? { commands } : {},
    }, options)
    assertInputNotRevoked()
    await connection.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      ...baseKeyPayload,
      modifiers: modMask,
    }, options)
  } finally {
    for (let index = pressed.length - 1; index >= 0; index -= 1) {
      const mod = pressed[index]!
      activeMask &= ~mod.bit
      try {
        assertInputNotRevoked()
        await connection.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: mod.key,
          code: mod.code,
          windowsVirtualKeyCode: mod.virtualKeyCode,
          nativeVirtualKeyCode: mod.virtualKeyCode,
          modifiers: activeMask,
        }, options)
      } catch {
        // 抬起修饰键失败不覆盖原错误。
      }
    }
  }
}
