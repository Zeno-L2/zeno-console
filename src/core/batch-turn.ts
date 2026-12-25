import { settlement } from 'znn-typescript-sdk'
import type {
  SettlementDomainInfo,
  SettlementExecutor,
  SettlementPauseInfo,
  SettlementPeripheryConfig,
} from 'znn-typescript-sdk'
import { NETWORK_RULES } from '../config'
import { inForce } from './pause'

/** Below this many momentums a wait for a batch is an ordinary one. */
export const ORDINARY_WAIT = 30

export interface BatchWait {
  /** The momentums the domain's inputs have waited for the next batch. */
  waited: number
  /** The registered executors that may submit. */
  executors: number
  /**
   * The momentums until any of them may submit the batch, not only the
   * one whose turn it is; 0 or less once they may. Null when there is
   * no other, or no delay is set.
   */
  untilOpen: number | null
  /** The height at which that begins. */
  openAt: number | null
}

/**
 * The wait of a domain's inputs for their next batch, as Settlement
 * counts it (go-zenon BacklogSince): from the oldest input or the last
 * batch, and from the end of a later submit pause. Null while nothing
 * waits, the wait is an ordinary one, or a submit pause is in force.
 */
export function batchWait(
  domain: SettlementDomainInfo,
  pause: SettlementPauseInfo,
  periphery: SettlementPeripheryConfig | null,
  executors: SettlementExecutor[],
  height: number
): BatchWait | null {
  if (domain.backlogSinceHeight === 0) return null
  let since = domain.backlogSinceHeight
  for (const p of [pause.global, pause.domains.find((d) => d.domainId === domain.domainId)]) {
    if (!p) continue
    if (inForce(p.submitPaused, p.submitEndHeight, height)) return null
    since = Math.max(since, p.submitEndHeight)
  }
  const waited = height - since
  if (waited < ORDINARY_WAIT) return null
  const active = executors.filter((e) => e.status === settlement.ExecutorStatus.ACTIVE).length
  const openAt = periphery && active > 1 ? since + Number(periphery.fallbackDelay) : null
  return { waited, executors: active, openAt, untilOpen: openAt === null ? null : openAt - height }
}

/**
 * The height at which an executor that missed its turn takes part in
 * the rotation again, or null when it does now. A mark of fee epoch M
 * holds through epoch M + 1. A chain without an entry in NETWORK_RULES
 * has the epoch of a release build.
 */
export function backInRotationAt(executor: SettlementExecutor, height: number, chainId: number | null): number | null {
  if (!executor.timedOut) return null
  const epoch = (NETWORK_RULES[chainId ?? 1] ?? NETWORK_RULES[1]).feeEpochMomentums
  const back = (executor.timedOutEpoch + 2) * epoch
  return height < back ? back : null
}
