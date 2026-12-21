import { describe, expect, it } from 'vitest'
import { BrowserError } from '../browser/types.ts'
import {
  assertExecuteAllowed,
  BROWSER_EXECUTE_ALLOWED,
  extractEvaluateException,
  extractEvaluateValue,
  translateEvaluateError,
} from './execute.ts'

const DENIED_METHODS = [
  'Emulation.setDeviceMetricsOverride',
  'Emulation.setUserAgentOverride',
  'Target.attachToTarget',
  'Browser.close',
  'Fetch.enable',
  'Overlay.highlightNode',
  'Input.dispatchMouseEvent',
  'Network.emulateNetworkConditions',
  'Network.setExtraHTTPHeaders',
  'Network.setCacheDisabled',
  'Page.addScriptToEvaluateOnNewDocument',
  'Page.removeScriptToEvaluateOnNewDocument',
  'Page.setBypassCSP',
  'Debugger.enable',
  'completely.unknown.command',
]

describe('assertExecuteAllowed', () => {
  it('rejects every denied command with the full method name in the message', () => {
    for (const method of DENIED_METHODS) {
      try {
        assertExecuteAllowed(method)
        throw new Error(`expected "${method}" to be rejected`)
      } catch (error: unknown) {
        if (!(error instanceof BrowserError)) throw error
        expect(error.code, method).toBe('BROWSER_EXECUTE_NOT_ALLOWED')
        expect(error.message, method).toContain(method)
      }
    }
  })

  it('points Input.* denials at the dedicated tools instead of leaving the model stuck (2026-09-18)', () => {
    try {
      assertExecuteAllowed('Input.insertText')
      throw new Error('expected Input.insertText to be rejected')
    } catch (error: unknown) {
      if (!(error instanceof BrowserError)) throw error
      expect(error.code).toBe('BROWSER_EXECUTE_NOT_ALLOWED')
      expect(error.message).toContain('webpage_mouse')
      expect(error.message).toContain('webpage_input')
    }
  })

  it('accepts exactly the allow-listed commands and nothing else', () => {

    for (const method of BROWSER_EXECUTE_ALLOWED) {
      expect(() => assertExecuteAllowed(method), method).not.toThrow()
    }
    expect(() => assertExecuteAllowed('Network.setBlockedURLs')).toThrow(BrowserError)
  })
})

describe('extractEvaluateValue', () => {
  it('rejects a DOM node that silently serializes to {} ([V22])', () => {
    for (const remote of [
      { type: 'object', subtype: 'node', value: {} },
      { type: 'object', subtype: 'node' },
      { type: 'object', value: {} },
    ]) {
      try {
        extractEvaluateValue({ result: remote })
        throw new Error('expected an unserializable rejection')
      } catch (error: unknown) {
        if (!(error instanceof BrowserError)) throw error
        expect(error.code).toBe('BROWSER_EXECUTE_RESULT_UNSERIALIZABLE')
        expect(error.message).toContain('JSON string')
      }
    }
  })

  it('passes plain values through unchanged', () => {
    expect(extractEvaluateValue({ result: { type: 'number', value: 2 } })).toBe(2)
    expect(extractEvaluateValue({ result: { type: 'string', value: 'ok' } })).toBe('ok')
    expect(extractEvaluateValue({ result: { type: 'object', value: { a: 1 } } })).toEqual({ a: 1 })
    expect(extractEvaluateValue({ result: { type: 'object', value: [1, 2] } })).toEqual([1, 2])
    expect(extractEvaluateValue({ result: { type: 'undefined' } })).toBeUndefined()
    expect(extractEvaluateValue({ result: { type: 'boolean', value: null } })).toBeNull()
  })

  it('stays a rejection for an empty object, but says what to do about it (2026-09-18)', () => {
    try {
      extractEvaluateValue({ result: { type: 'object', value: {} } })
      throw new Error('expected a rejection for an empty object')
    } catch (error: unknown) {
      if (!(error instanceof BrowserError)) throw error
      expect(error.code).toBe('BROWSER_EXECUTE_RESULT_UNSERIALIZABLE')
      expect(error.message).toContain('JSON.stringify({})')
      expect(error.message).toContain('JSON string')
      expect(error.message).toContain('NOT rolled back')
    }
    try {
      extractEvaluateValue({ result: { type: 'object', subtype: 'node' } })
      throw new Error('expected a rejection for a DOM node')
    } catch (error: unknown) {
      if (!(error instanceof BrowserError)) throw error
      expect(error.message).toContain('DOM node')
      expect(error.message).toContain('JSON string')
    }
  })

  it('rejects function and symbol results that cannot cross the CDP boundary', () => {
    for (const type of ['function', 'symbol']) {
      expect(() => extractEvaluateValue({ result: { type } }))
        .toThrow(expect.objectContaining({ code: 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE' }))
    }
  })

  it('rejects a function in the shape CDP actually returns (2026-09-20 · V43)', () => {
    try {
      extractEvaluateValue({ result: { type: 'function', value: {} } })
      throw new Error('expected a rejection for a function result')
    } catch (error: unknown) {
      if (!(error instanceof BrowserError)) throw error
      expect(error.code).toBe('BROWSER_EXECUTE_RESULT_UNSERIALIZABLE')
      expect(error.message).toContain('function')
      expect(error.message).toContain('JSON string')
      expect(error.message).toContain('NOT rolled back')
    }
    expect(extractEvaluateValue({ result: { type: 'undefined' } })).toBeUndefined()
  })

  it('rejects a malformed CDP result body', () => {
    expect(() => extractEvaluateValue(undefined))
      .toThrow(expect.objectContaining({ code: 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE' }))
    expect(() => extractEvaluateValue({}))
      .toThrow(expect.objectContaining({ code: 'BROWSER_EXECUTE_RESULT_UNSERIALIZABLE' }))
  })

  it('an unawaited Promise says the expression already ran instead of pretending nothing happened ([V22]/S5)', () => {
    try {
      extractEvaluateValue({ result: { type: 'object', subtype: 'promise', description: 'Promise' } })
      throw new Error('expected an unserializable rejection')
    } catch (error: unknown) {
      if (!(error instanceof BrowserError)) throw error
      expect(error.code).toBe('BROWSER_EXECUTE_RESULT_UNSERIALIZABLE')
      expect(error.message).toContain('Promise')
      expect(error.message).toContain('already run')
      expect(error.message).toContain('NOT rolled back')
    }
  })
})

describe('extractEvaluateException', () => {
  it('surfaces the real exception when the expression throws or an awaited promise rejects', () => {
    expect(extractEvaluateException({
      result: { type: 'object', subtype: 'error' },
      exceptionDetails: {
        text: 'Uncaught (in promise)',
        exception: { description: 'Error: ENOENT\n    at <anonymous>:1:1' },
      },
    })).toBe('Error: ENOENT\n    at <anonymous>:1:1')

    expect(extractEvaluateException({ result: { type: 'number', value: 1 } })).toBeUndefined()
    expect(extractEvaluateException(undefined)).toBeUndefined()
    expect(extractEvaluateException({ exceptionDetails: { text: 'Uncaught' } })).toBe('Uncaught')
    expect(extractEvaluateException({ exceptionDetails: {} })).toContain('unknown error')
  })
})

describe('translateEvaluateError', () => {
  it('maps both [V22] serialization error messages to the unserializable code', () => {
    for (const message of [
      'Object reference chain is too long',
      "Object couldn't be returned by value",
    ]) {
      const mapped = translateEvaluateError(new BrowserError(`CDP error: ${message}`, 'BROWSER_PROTOCOL_ERROR'))
      expect(mapped).toBeInstanceOf(BrowserError)
      expect((mapped as BrowserError).code).toBe('BROWSER_EXECUTE_RESULT_UNSERIALIZABLE')
    }
  })

  it('maps the CBOR depth error too (2026-09-20 · V42)', () => {
    const mapped = translateEvaluateError(new BrowserError(
      'CDP error: Failed to convert response to JSON: CBOR: stack limit exceeded at position 3040 (code -32000)',
      'BROWSER_PROTOCOL_ERROR',
    ))
    expect(mapped).toBeInstanceOf(BrowserError)
    expect((mapped as BrowserError).code).toBe('BROWSER_EXECUTE_RESULT_UNSERIALIZABLE')
    expect((mapped as BrowserError).message).toContain('JSON string')
    expect((mapped as BrowserError).message).toContain('NOT rolled back')
  })

  it('passes unrelated errors through untouched', () => {
    const protocol = new BrowserError('CDP error: something else', 'BROWSER_PROTOCOL_ERROR')
    expect(translateEvaluateError(protocol)).toBe(protocol)

    const detached = new BrowserError('the CDP debugger is detached', 'BROWSER_DEBUGGER_DETACHED')
    expect(translateEvaluateError(detached)).toBe(detached)

    const plain = new Error('not ours')
    expect(translateEvaluateError(plain)).toBe(plain)
  })
})
