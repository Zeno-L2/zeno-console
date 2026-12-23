import { ref, watch } from 'vue'
import type { Ref } from 'vue'
import { refusedInputs } from '../refused-inputs'
import type { RefusedInputs } from '../refused-inputs'
import { SettlementService } from '../settlement-service'
import { useMomentumTick } from './useMomentumTick'
import { useNetwork } from './useNetwork'

/**
 * What Settlement refuses of the domain's inputs, read again at every new
 * momentum. Null while it takes them all, and until the first read answers.
 */
export function useRefusedInputs(domainId: Ref<number>) {
  const network = useNetwork()
  const refused = ref<RefusedInputs | null>(null)
  // Only the latest read may write, so a slow answer cannot speak for another domain.
  let request = 0

  async function load(knownHeight?: number) {
    const mine = ++request
    const id = domainId.value
    try {
      const service = SettlementService.getInstance()
      const [pause, height] = await Promise.all([service.getPauseState(), knownHeight ?? service.getFrontierHeight()])
      if (mine === request) refused.value = refusedInputs(id, pause, height)
    } catch {
      // A read that failed ends no pause, so the last answer stands.
    }
  }

  watch(
    [domainId, () => network.currentNode.value],
    () => {
      refused.value = null
      void load()
    },
    { immediate: true }
  )
  useMomentumTick((height) => void load(height))

  return refused
}
