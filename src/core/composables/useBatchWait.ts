import { backlog, holdOf } from '../batch-turn'
import type { BatchWait } from '../batch-turn'
import { SettlementService } from '../settlement-service'
import { useNodeRead } from './useNodeRead'

async function readWait(domainId: number): Promise<BatchWait | null> {
  const service = SettlementService.getInstance()
  const [domain, pause, height] = await Promise.all([
    service.getDomain(domainId),
    service.getPauseState(),
    service.getFrontierHeight(),
  ])
  const waiting = domain && backlog(domain, pause, height)
  if (!waiting) return null
  const { waited, since, pausedUntil } = waiting
  const batches = domain.inputCursor?.nextBatchId ?? 0
  if (pausedUntil !== null) return { waited, batches, hold: { kind: 'paused', until: pausedUntil } }
  const [periphery, set, pillars] = await Promise.all([
    service.getPeripheryConfig(),
    service.getExecutorSet(),
    service.getActivePillars(),
  ])
  return { waited, batches, hold: holdOf(since, height, periphery, set.list, pillars) }
}

/** The wait of the domain's inputs for their next batch, read with each momentum. Null while there is nothing to say. */
export function useBatchWait(domainId: () => number) {
  return useNodeRead(domainId, () => readWait(domainId()), () => true)
}
