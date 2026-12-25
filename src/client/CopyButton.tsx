import { useEffect, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react'
import { copyText } from './diagnostics.ts'

type CopyState = 'idle' | 'copied' | 'failed'

const COPIED_MS = 1600
const FAILED_MS = 3000

const LIVE_REGION_STYLE: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
}

// 文档失焦时剪贴板写入可能返回成功但实际未生效，需用 document.hasFocus() 兜底。
function isDocumentFocusLost(): boolean {
  if (typeof globalThis.document === 'undefined') return false
  return globalThis.document.hasFocus() === false
}

export interface CopyButtonProps {
  readonly label: string
  readonly copiedLabel: string
  readonly failedLabel: string
  readonly text: () => string
  readonly title?: string | undefined
  readonly style?: CSSProperties | undefined
  readonly onCopied?: (() => void) | undefined
}

export function CopyButton(props: CopyButtonProps): ReactNode {
  const { label, copiedLabel, failedLabel, text, title, style, onCopied } = props
  const [state, setState] = useState<CopyState>('idle')
  const [busy, setBusy] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const seq = useRef(0)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (timer.current !== undefined) {
        clearTimeout(timer.current)
        timer.current = undefined
      }
    }
  }, [])

  const settle = (id: number, ok: boolean): void => {
    if (!mounted.current || id !== seq.current) return
    setBusy(false)
    setState(ok ? 'copied' : 'failed')
    const delay = ok ? COPIED_MS : FAILED_MS
    timer.current = setTimeout(() => {
      timer.current = undefined
      if (!mounted.current || id !== seq.current) return
      setState('idle')
    }, delay)
  }

  const onClick = (event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    const id = ++seq.current
    if (timer.current !== undefined) {
      clearTimeout(timer.current)
      timer.current = undefined
    }
    setState('idle')
    setBusy(true)

    let report: string
    try {
      report = text()
    } catch {
      settle(id, false)
      return
    }

    void copyText(report)
      .then((ok) => {
        const copied = ok && !isDocumentFocusLost()
        settle(id, copied)
        if (copied) onCopied?.()
      })
      .catch(() => settle(id, false))
  }

  const feedback = state === 'idle' ? '' : state === 'copied' ? copiedLabel : failedLabel
  const tone = state === 'copied'
    ? 'var(--dsw-alias-status-success, #2f8f4e)'
    : state === 'failed' ? 'var(--dsw-alias-status-error, #d04444)' : 'inherit'

  return (
    <>
      <button
        type="button"
        data-dsh-browser-copy={state}
        aria-busy={busy}
        title={title ?? label}
        onClick={onClick}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0,
          border: '0.5px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.35))',
          borderRadius: 6, padding: '0 6px', background: 'transparent',
          font: 'inherit', fontSize: 11, lineHeight: '18px', whiteSpace: 'nowrap',
          cursor: 'pointer', color: tone,
          ...style,
        }}
      >
        {state === 'copied' ? copiedLabel : state === 'failed' ? failedLabel : label}
      </button>
      {}
      <span role="status" aria-live="polite" style={LIVE_REGION_STYLE}>{feedback}</span>
    </>
  )
}
