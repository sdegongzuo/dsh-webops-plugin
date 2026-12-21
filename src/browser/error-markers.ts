export const DISPATCH_NOT_REPLAYED =
  ' dispatch_state=not_dispatched; the original action was not replayed.'

export const RECOVERY_OBSERVATION_MISSING = ' Recovery observation unavailable.'

export const RECOVERY_ADVICE_PREFIX = 'Recovery: '

export const DISPATCH_NOT_REPLAYED_BLOCK = 'dispatch_state=not_dispatched. The original action failed and was NOT replayed. '
  + 'Check the current page below, then use its NEW refs directly; another full snapshot is unnecessary unless details are missing.'

export const SNAPSHOT_HEADING = 'Recovery observation:'

export const PROJECTION_RECEIPT = 'receipt=error_projection'

export const ACTION_SENT_BLOCK = 'action_sent=true. The target action may have reached the page and was NOT replayed. '
  + 'Check the current page below; do not repeat it just because the follow-up observation failed.'

export const ACTION_UNCERTAIN_BLOCK = 'action_sent=unknown. Whether the target action reached the page is unknown, and it was NOT replayed. '
  + 'Check the current page below before any further write.'
export const PROJECTION_INTERACTION_RULE =
  'Click/fill/press use [ref=eN] controls only; [anchor=eN] headings are read-only.'

export const OBSOLETE_EPOCH_HINT =
  'Hint: an earlier observe=true or full snapshot may have advanced the ref epoch. Omit observe on intermediate steps or read the new ref from the latest receipt before the next call.'

export function projectionHeaderLine(
  code: string,
  reason: string | undefined,
  receipt?: { actionSent: string; retry: string },
): string {
  const sent = receipt?.actionSent ?? 'false'
  const retry = receipt?.retry ?? 'reobserve'
  return `[${code}] ${PROJECTION_RECEIPT} action_sent=${sent} retry=${retry}${reason === undefined ? '' : ` reason=${reason}`}`
}
