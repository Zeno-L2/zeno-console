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

/** The wait of a domain's inputs for their next batch. */
export interface Backlog {
  /** The height from which Settlement counts it. */
  since: number
  waited: number
  /** The height at which a submit pause in force ends. Until then it holds every batch back. */
  pausedUntil: number | null
}

/** Who may submit the batch that is late. */
export type Hold =
  /** Nobody before `until`, unless the pause is ended earlier. */
  | { kind: 'paused'; until: number }
  /** Nobody: no registered executor belongs to an active pillar. */
  | { kind: 'nobody' }
  /** The only executor there is. */
  | { kind: 'one' }
  /** The executor whose turn it is, since no fallback delay is set. */
  | { kind: 'turn' }
  /** Every executor from `openAt` on, which is `left` momentums away; 0 or less once they may. */
  | { kind: 'fallback'; openAt: number; left: number }

export interface BatchWait {
  waited: number
  /** The batches Settlement holds. */
  batches: number
  hold: Hold
}

/**
 * The backlog as Settlement counts it (go-zenon BacklogSince): from the
 * oldest input or the last batch, and from the end of a later submit
 * pause. Null while nothing waits or the wait is an ordinary one.
 */
export function backlog(domain: SettlementDomainInfo, pause: SettlementPauseInfo, height: number): Backlog | null {
  if (domain.backlogSinceHeight === 0) return null
  let since = domain.backlogSinceHeight
  let pausedUntil: number | null = null
  for (const p of [pause.global, pause.domains.find((d) => d.domainId === domain.domainId)]) {
    if (!p) continue
    if (inForce(p.submitPaused, p.submitEndHeight, height)) pausedUntil = Math.max(pausedUntil ?? 0, p.submitEndHeight)
    else since = Math.max(since, p.submitEndHeight)
  }
  const waited = height - since
  return waited < ORDINARY_WAIT ? null : { since, waited, pausedUntil }
}

/**
 * Who may submit while no pause holds the batches back. A registration
 * outlives its pillar, and Settlement takes no batch from the executor
 * of a revoked one (go-zenon isActiveMember).
 */
export function holdOf(
  since: number,
  height: number,
  periphery: SettlementPeripheryConfig | null,
  executors: SettlementExecutor[],
  activePillars: ReadonlySet<string>
): Hold {
  const able = executors.filter((e) => e.status === settlement.ExecutorStatus.ACTIVE && activePillars.has(e.pillarName))
  if (able.length === 0) return { kind: 'nobody' }
  if (able.length === 1) return { kind: 'one' }
  if (!periphery) return { kind: 'turn' }
  const openAt = since + Number(periphery.fallbackDelay)
  return { kind: 'fallback', openAt, left: openAt - height }
}

/**
 * The missed turn of an executor, or null when it means nothing any
 * more. A mark of fee epoch M keeps the executor out of the rotation
 * through epoch M + 1, and a batch it submits before that ends the mark.
 * After that the mark stays without a meaning. On a chain whose fee
 * epoch the console does not know, `backAt` is null and the turn may be
 * long past.
 */
export function missedTurn(
  executor: SettlementExecutor,
  height: number,
  chainId: number | null
): { epoch: number; backAt: number | null } | null {
  if (!executor.timedOut) return null
  const epoch = executor.timedOutEpoch
  const length = chainId === null ? undefined : NETWORK_RULES[chainId]?.feeEpochMomentums
  if (length === undefined) return { epoch, backAt: null }
  const backAt = (epoch + 2) * length
  return height < backAt ? { epoch, backAt } : null
}

/** The domain a call to Settlement queues an input for. Every such method takes it as its first argument. */
export function domainOfInput(data: Uint8Array): number {
  return new DataView(data.buffer, data.byteOffset + 4, 32).getUint32(28)
}
