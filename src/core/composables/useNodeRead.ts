import { ref, watch } from 'vue'
import type { Ref } from 'vue'
import { useMomentumTick } from './useMomentumTick'
import { useSameNetwork } from './useSameNetwork'

/**
 * A value read from the user's node: at once, at once again for another
 * key, and with each momentum while `follow` says so of the last value.
 * A failed read leaves the value as it was and is made again with the
 * next momentum. Null until the node has answered.
 *
 * Once the console follows a node of another network, nothing is read
 * and a value that would be read again is dropped.
 */
export function useNodeRead<T>(
  key: () => string | number,
  read: () => Promise<T | null>,
  follow: (value: T | null) => boolean
): Ref<T | null> {
  const value = ref(null) as Ref<T | null>
  const sameNetwork = useSameNetwork(key)
  // Only the latest read may write the value.
  let requestId = 0
  let reading = false

  async function next() {
    const id = ++requestId
    reading = true
    try {
      const answer = await read()
      if (id === requestId) value.value = answer
    } catch {
      // The next momentum brings another read.
    } finally {
      if (id === requestId) reading = false
    }
  }

  function drop() {
    requestId++
    reading = false
    value.value = null
  }

  watch(
    key,
    () => {
      drop()
      void next()
    },
    { immediate: true }
  )
  watch(sameNetwork, (same) => {
    if (!same && follow(value.value)) drop()
  })
  useMomentumTick(() => {
    // A node slower than the momentums still gets to answer.
    if (!reading && sameNetwork.value && follow(value.value)) void next()
  })
  return value
}
