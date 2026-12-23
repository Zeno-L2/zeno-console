import { computed, shallowReactive, watch } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import { AccountService } from '../account-service'
import type { TokenInfo } from '../account-service'
import { useNetwork } from './useNetwork'

// Module-level reactive state, shared across every useToken() caller, by `node token`. A token
// never changes its symbol or its decimals, so one read of a known token is enough for a node.
const tokens = shallowReactive(new Map<string, TokenInfo | null>())
const reading = new Set<string>()

const keyOf = (zts: string) => `${useNetwork().currentNode.value} ${zts}`

async function read(zts: string) {
  const key = keyOf(zts)
  if (reading.has(key)) return
  reading.add(key)
  try {
    const token = await AccountService.getInstance().getToken(zts)
    // While the node is switched, the answer can come from either.
    if (keyOf(zts) === key && !useNetwork().isChecking.value) tokens.set(key, token)
  } catch (err) {
    console.error(`Failed to read the token ${zts}:`, err)
  } finally {
    reading.delete(key)
  }
}

/** Forgets every token read. Tests use it. */
export function clearTokens() {
  tokens.clear()
}

/**
 * The symbol and decimals of the token at `zts`. Undefined until the
 * node has answered: a read that fails is made again with the next
 * momentum, and one for another node once the console is connected to
 * it. Null for a token the node does not know, which the next caller
 * asks for again.
 */
export function useToken(zts: Ref<string | null>): ComputedRef<TokenInfo | null | undefined> {
  const { isChecking, currentMomentum, currentNode } = useNetwork()
  const token = computed(() => (zts.value === null ? null : tokens.get(keyOf(zts.value))))
  const ask = () => {
    if (zts.value !== null && !isChecking.value) void read(zts.value)
  }
  watch(zts, () => !token.value && ask(), { immediate: true })
  // At start a saved node is named only once the first check is over.
  watch([isChecking, currentMomentum, currentNode], () => token.value === undefined && ask())
  return token
}
