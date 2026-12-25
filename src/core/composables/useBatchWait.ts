import { onScopeDispose, ref, watch } from 'vue'
import { batchWait } from '../batch-turn'
import type { BatchWait } from '../batch-turn'
import { SettlementService } from '../settlement-service'
import { useMomentumTick } from './useMomentumTick'
import { useNetwork } from './useNetwork'

/**
 * The wait of the domain's inputs for their next batch, read from the
 * user's node with each momentum. Null while there is nothing to say,
 * and once the console follows a node of another network.
 */
export function useBatchWait(domainId: () => number) {
  const wait = ref<BatchWait | null>(null)
  const { nodeChainId } = useNetwork()
  let chain: number | null = null
  // Only the latest read may write the wait.
  let requestId = 0

  async function read() {
    const id = ++requestId
    chain ??= nodeChainId.value
    if (nodeChainId.value !== chain) {
      wait.value = null
      return
    }
    const service = SettlementService.getInstance()
    try {
      const [domain, pause, periphery, set, height] = await Promise.all([
        service.getDomain(domainId()),
        service.getPauseState(),
        service.getPeripheryConfig(),
        service.getExecutorSet(),
        service.getFrontierHeight(),
      ])
      if (id === requestId) wait.value = domain && batchWait(domain, pause, periphery, set.list, height)
    } catch {
      // The next momentum brings another read.
    }
  }

  watch(
    domainId,
    () => {
      wait.value = null
      void read()
    },
    { immediate: true }
  )
  useMomentumTick(() => void read())
  onScopeDispose(() => requestId++)
  return wait
}
