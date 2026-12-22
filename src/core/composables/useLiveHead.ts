import { computed, onScopeDispose, watch } from 'vue'
import type { Ref } from 'vue'
import { useDomainHeads } from './useDomainHeads'

/**
 * Follows a domain's head while the caller is mounted and returns it.
 * `onNewBatch` runs when the latest or pending batch of the same domain
 * changes. A status-only change does not call it. It also runs when the
 * gateway answers again after a failed read of the head, because the
 * caller's own reads failed with it.
 */
export function useLiveHead(domainId: Ref<number | null>, onNewBatch: () => void = () => undefined) {
  const { heads, errors, follow } = useDomainHeads()
  const head = computed(() => (domainId.value === null ? null : (heads.value[domainId.value] ?? null)))

  let stop: (() => void) | null = null
  watch(
    domainId,
    (id) => {
      stop?.()
      stop = id === null ? null : follow(id)
    },
    { immediate: true }
  )
  onScopeDispose(() => stop?.())

  const key = computed(() => (head.value ? `${head.value.latest?.batchId ?? ''}/${head.value.pending?.batchId ?? ''}` : null))
  const failing = computed(() => domainId.value !== null && errors.value[domainId.value] !== undefined)
  watch([domainId, key, failing], ([id, next, fails], [previousId, previous, failed]) => {
    if (id !== previousId) return
    if ((previous !== null && next !== null && next !== previous) || (failed && !fails)) onNewBatch()
  })

  return head
}
