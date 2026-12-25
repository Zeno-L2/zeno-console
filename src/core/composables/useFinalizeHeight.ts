import { SettlementService } from '../settlement-service'
import { useNodeRead } from './useNodeRead'

/**
 * The momentum height at which Settlement on the user's node makes the
 * batch final. Null until the node has answered with the batch.
 */
export function useFinalizeHeight(domainId: () => number, batchId: () => bigint) {
  return useNodeRead(
    () => `${domainId()}/${batchId()}`,
    async () => (await SettlementService.getInstance().getBatch(domainId(), batchId()))?.finalizeAtHeight ?? null,
    (height) => height === null
  )
}
