import { useEffect, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import { BROWSER_NS } from './locales.ts'
import { callFromBlock, parseBrowserUrl, type WireImageRef } from './observation.ts'

const OUTLINE_MAX_LINES = 60
const OUTLINE_MAX_CHARS = 6000

export interface ImageLoaderFace {
  (attachment: WireImageRef): Promise<string>
  peek?: ((attachment: WireImageRef) => string | undefined) | undefined
}

export type BrowserToolRowProps = ToolCallViewProps & PropsLocale<typeof BROWSER_NS>

function useImageUrl(ref: WireImageRef | undefined, load: ImageLoaderFace): string | undefined {
  const [url, setUrl] = useState<string | undefined>(undefined)
  const attachmentId = ref?.attachmentId
  useEffect(() => {
    if (ref === undefined) {
      setUrl(undefined)
      return
    }
    const peeked = load.peek?.(ref)
    if (peeked !== undefined) {
      setUrl(peeked)
      return
    }
    let live = true
    load(ref).then(
      (resolved) => { if (live) setUrl(resolved) },
      () => { if (live) setUrl(undefined) },
    )
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachmentId, load])
  return url
}

function outlineOf(text: string): string {
  const clipped = text.length > OUTLINE_MAX_CHARS ? `${text.slice(0, OUTLINE_MAX_CHARS)}\n…` : text
  const lines = clipped.split('\n')
  return lines.length > OUTLINE_MAX_LINES ? `${lines.slice(0, OUTLINE_MAX_LINES).join('\n')}\n…` : clipped
}

export function BrowserToolRow(props: BrowserToolRowProps) {
  const { block, toolName, loadImage, t } = props
  const call = callFromBlock(block, toolName)
  const url = parseBrowserUrl(call.argsRaw)
  const imageUrl = useImageUrl(call.image, loadImage as unknown as ImageLoaderFace)

  const state = !call.settled ? 'running' : call.isError ? 'error' : 'ok'
  const stateText = !call.settled ? t('active') : call.isError ? t('failed') : t('idle')

  return (
    <div
      data-dsh-browser-row={toolName}
      data-dsh-browser-state={state}
      style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <code style={{ fontWeight: 600 }}>{toolName}</code>
        <span style={{ opacity: 0.7 }}>{stateText}</span>
      </div>
      {url === undefined ? null : (
        <div style={{ display: 'flex', gap: 6, opacity: 0.85 }}>
          <span>{t('url')}</span>
          <code data-dsh-browser-url style={{ wordBreak: 'break-all' }}>{url}</code>
        </div>
      )}
      {imageUrl === undefined ? null : (
        <img
          data-dsh-browser-shot=""
          src={imageUrl}
          alt={call.image?.name ?? t('screenshot')}
          style={{ maxWidth: '100%', borderRadius: 6, border: '1px solid rgba(127,127,127,0.35)' }}
        />
      )}
      {call.settled && call.resultText !== '' ? (
        <pre
          data-dsh-browser-outline=""
          style={{
            margin: 0, maxHeight: 320, overflow: 'auto', whiteSpace: 'pre-wrap',
            wordBreak: 'break-word', opacity: 0.9, fontSize: 11,
          }}
        >
          {outlineOf(call.resultText)}
        </pre>
      ) : null}
    </div>
  )
}
