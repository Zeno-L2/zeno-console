import { settlement } from 'znn-typescript-sdk'
import type { SettlementPauseInfo, SettlementPauseState } from 'znn-typescript-sdk'
import { domainPhase, phaseOf } from './pause'

/** Which of a domain's inputs Settlement refuses. */
export type RefusedInputs =
  /** A submit pause is in force: every input, until `until` at the latest. */
  | { kind: 'all'; until: number }
  /** The domain's status is paused: every input but a call that carries no value. */
  | { kind: 'value' }

/** What Settlement refuses of the domain's inputs at `frontierHeight`. Null when it takes them all. */
export function refusedInputs(domainId: number, pause: SettlementPauseInfo, frontierHeight: number): RefusedInputs | null {
  const own = pause.domains.find((d) => d.domainId === domainId)
  const submit = (p: Pick<SettlementPauseState, 'submitPaused' | 'submitEndHeight'> | null | undefined) =>
    phaseOf(p?.submitPaused ?? false, p?.submitEndHeight ?? 0, frontierHeight, null)
  const phase = domainPhase(submit(pause.global), submit(own))
  if (phase.kind === 'paused') return { kind: 'all', until: phase.until }
  return own?.status === settlement.DomainStatus.PAUSED ? { kind: 'value' } : null
}

/** Says that a submit pause is in force. */
export const inputsPaused = (domainId: number, until: number) =>
  `Inputs are paused for domain ${domainId}, until height ${until} at the latest.`
