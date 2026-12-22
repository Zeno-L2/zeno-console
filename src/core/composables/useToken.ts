import { computed, shallowReactive, watch } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import { AccountService } from '../account-service'
import type { TokenInfo } from '../account-service'

// Module-level reactive state, shared across every useToken() caller. A token never changes its
// symbol or its decimals, so one read of a known token is enough.
const tokens = shallowReactive(new Map<string, TokenInfo | null>())
const reading = new Set<string>()

async function read(zts: string) {
  if (reading.has(zts)) return
  reading.add(zts)
  try {
    tokens.set(zts, await AccountService.getInstance().getToken(zts))
  } catch (err) {
    console.error(`Failed to read the token ${zts}:`, err)
  } finally {
    reading.delete(zts)
  }
}

/** Forgets every token read. Tests use it. */
export function clearTokens() {
  tokens.clear()
}

/**
 * The symbol and decimals of the token at `zts`. Undefined until the
 * node has answered, and null for a token it does not know, which the
 * next caller asks for again.
 */
export function useToken(zts: Ref<string | null>): ComputedRef<TokenInfo | null | undefined> {
  watch(
    zts,
    (value) => {
      if (value && !tokens.get(value)) void read(value)
    },
    { immediate: true }
  )
  return computed(() => (zts.value === null ? null : tokens.get(zts.value)))
}
