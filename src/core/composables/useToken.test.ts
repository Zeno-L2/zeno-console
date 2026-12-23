import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { AccountService } from '../account-service'
import type { TokenInfo } from '../account-service'
import { useNetwork } from './useNetwork'
import { clearTokens, useToken } from './useToken'

const TEST = 'zts1test'
const OTHER = 'zts1other'

/** A node that knows `known`, and how often it was asked for each token. */
function node(known: Record<string, TokenInfo>) {
  const getToken = vi.fn(async (zts: string): Promise<TokenInfo | null> => known[zts] ?? null)
  vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getToken } as never)
  return getToken
}
let callers = effectScope()
const use = (zts: Parameters<typeof useToken>[0]) => callers.run(() => useToken(zts))!

describe('useToken', () => {
  const { currentNode, currentMomentum, isChecking } = useNetwork()
  const [before, height] = [currentNode.value, currentMomentum.value]
  afterEach(() => {
    callers.stop()
    callers = effectScope()
    clearTokens()
    vi.restoreAllMocks()
    currentNode.value = before
    currentMomentum.value = height
    isChecking.value = false
  })

  it('gives undefined until the node answers, then the token, read once for every caller', async () => {
    const getToken = node({ [TEST]: { symbol: 'TEST', decimals: 6 } })
    const [a, b] = [use(ref(TEST)), use(ref(TEST))]
    expect(a.value).toBeUndefined()
    await flushPromises()
    expect(a.value).toEqual({ symbol: 'TEST', decimals: 6 })
    expect(b.value).toBe(a.value)
    use(ref(TEST))
    expect(getToken).toHaveBeenCalledTimes(1)
  })

  it('follows the token it is given, and reads nothing for none', async () => {
    const getToken = node({ [TEST]: { symbol: 'TEST', decimals: 6 }, [OTHER]: { symbol: 'OTHER', decimals: 0 } })
    const zts = ref<string | null>(null)
    const token = use(zts)
    expect(token.value).toBeNull()
    expect(getToken).not.toHaveBeenCalled()
    zts.value = TEST
    await flushPromises()
    expect(token.value?.symbol).toBe('TEST')
    zts.value = OTHER
    await flushPromises()
    expect(token.value?.symbol).toBe('OTHER')
  })

  it('gives null for a token the node does not know, and asks again for the next caller', async () => {
    const known: Record<string, TokenInfo> = {}
    const getToken = node(known)
    const first = use(ref(TEST))
    await flushPromises()
    expect(first.value).toBeNull()
    known[TEST] = { symbol: 'TEST', decimals: 6 }
    use(ref(TEST))
    await flushPromises()
    expect(first.value?.symbol).toBe('TEST')
    expect(getToken).toHaveBeenCalledTimes(2)
  })

  it('stays undefined when the read fails, and asks again for the next caller and with the next momentum', async () => {
    const getToken = node({ [TEST]: { symbol: 'TEST', decimals: 6 } })
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    for (const again of [() => use(ref(TEST)), () => currentMomentum.value++]) {
      clearTokens()
      getToken.mockRejectedValueOnce(new Error('down'))
      const token = use(ref(TEST))
      await flushPromises()
      expect(token.value).toBeUndefined()
      expect(logged).toHaveBeenCalled()
      again()
      await flushPromises()
      expect(token.value?.symbol).toBe('TEST')
    }
  })

  it('asks no more with each momentum once the node has answered', async () => {
    const getToken = node({ [TEST]: { symbol: 'TEST', decimals: 6 } })
    use(ref(TEST))
    use(ref(OTHER))
    await flushPromises()
    currentMomentum.value++
    await flushPromises()
    expect(getToken.mock.calls).toEqual([[TEST], [OTHER]])
  })

  it('takes the word of the node in use, not of the one before', async () => {
    const getToken = node({ [TEST]: { symbol: 'TEST', decimals: 6 } })
    const [known, unknown] = [use(ref(TEST)), use(ref(OTHER))]
    await flushPromises()
    expect([known.value?.symbol, unknown.value]).toEqual(['TEST', null])

    // The console names the new node before it is connected to it.
    getToken.mockImplementation(async (zts) => (zts === OTHER ? { symbol: 'OTHER', decimals: 0 } : null))
    isChecking.value = true
    currentNode.value = 'ws://other'
    await flushPromises()
    expect([known.value, unknown.value, getToken.mock.calls.length]).toEqual([undefined, undefined, 2])
    isChecking.value = false
    await flushPromises()
    expect([known.value, unknown.value?.symbol]).toEqual([null, 'OTHER'])

    // Back on the first one, what it said still holds.
    currentNode.value = before
    expect([known.value?.symbol, unknown.value]).toEqual(['TEST', null])
  })

  it('asks for a saved node that is named only after the first check', async () => {
    const getToken = node({ [TEST]: { symbol: 'TEST', decimals: 6 } })
    isChecking.value = true
    const token = use(ref(TEST))
    isChecking.value = false
    await flushPromises()
    currentNode.value = 'ws://saved'
    await flushPromises()
    expect(token.value?.symbol).toBe('TEST')
    expect(getToken).toHaveBeenCalledTimes(2)
  })

  it('drops an answer that arrives while the node is switched, or after', async () => {
    let answer!: (token: TokenInfo) => void
    const getToken = node({})
    getToken.mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    const token = use(ref(TEST))
    isChecking.value = true
    answer({ symbol: 'OLD', decimals: 1 })
    await flushPromises()
    expect(token.value).toBeUndefined()
    isChecking.value = false
    await flushPromises()
    currentNode.value = 'ws://other'
    answer({ symbol: 'OLD', decimals: 1 })
    await flushPromises()
    currentNode.value = before
    expect(token.value).toBeUndefined()
  })
})
