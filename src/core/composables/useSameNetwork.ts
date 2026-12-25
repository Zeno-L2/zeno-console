import { computed, ref, watch } from 'vue'
import { useNetwork } from './useNetwork'

/**
 * Whether the console follows the network it followed when `key` last
 * changed. What a node says of a batch or a domain holds on its own
 * network only. False while the console checks a node, since the chain
 * id it has then can be that of the node before.
 */
export function useSameNetwork(key: () => string | number) {
  const { nodeChainId, isChecking } = useNetwork()
  const current = computed(() => (isChecking.value ? null : nodeChainId.value))
  const first = ref<number | null>(null)
  watch(
    [key, current],
    ([now, chain], [before]) => {
      if (now !== before || first.value === null) first.value = chain
    },
    { immediate: true }
  )
  return computed(() => current.value !== null && current.value === first.value)
}
