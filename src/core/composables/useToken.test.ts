import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { AccountService } from '../account-service'
import type { TokenInfo } from '../account-service'
import { clearTokens, useToken } from './useToken'

const TEST = 'zts1test'
const OTHER = 'zts1other'

/** A node that knows `known`, and how often it was asked for each token. */
function node(known: Record<string, TokenInfo>) {
  const getToken = vi.fn(async (zts: string) => known[zts] ?? null)
  vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getToken } as never)
  return getToken
}
const use = (zts: Parameters<typeof useToken>[0]) => effectScope().run(() => useToken(zts))!

describe('useToken', () => {
  afterEach(() => {
    clearTokens()
    vi.restoreAllMocks()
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

  it('stays undefined when the read fails, and asks again for the next caller', async () => {
    const getToken = node({ [TEST]: { symbol: 'TEST', decimals: 6 } })
    getToken.mockRejectedValueOnce(new Error('down'))
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const token = use(ref(TEST))
    await flushPromises()
    expect(token.value).toBeUndefined()
    expect(logged).toHaveBeenCalled()
    use(ref(TEST))
    await flushPromises()
    expect(token.value?.symbol).toBe('TEST')
  })
})
