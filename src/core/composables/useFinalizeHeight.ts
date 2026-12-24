import { onScopeDispose, ref, watch } from 'vue'
import { SettlementService } from '../settlement-service'
import { useMomentumTick } from './useMomentumTick'

/**
 * The momentum height at which Settlement on the user's node makes the
 * batch final. Null until the node has answered with the batch: a read
 * that finds none or fails is made again with the next momentum.
 */
export function useFinalizeHeight(domainId: () => number, batchId: () => bigint) {
  const height = ref<number | null>(null)
  // Only the latest read may write the height.
  let requestId = 0

  async function read() {
    const id = ++requestId
    try {
      const entry = await SettlementService.getInstance().getBatch(domainId(), batchId())
      if (id === requestId) height.value = entry?.finalizeAtHeight ?? null
    } catch {
      // The next momentum brings another read.
    }
  }

  watch(
    [domainId, batchId],
    () => {
      height.value = null
      void read()
    },
    { immediate: true }
  )
  useMomentumTick(() => {
    if (height.value === null) void read()
  })
  onScopeDispose(() => requestId++)
  return height
}
