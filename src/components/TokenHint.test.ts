import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { QSR_ZTS, TokenStandard } from 'znn-typescript-sdk'
import { AccountService } from '@/core'
import { clearTokens } from '@/core/composables/useToken'
import TokenHint from './TokenHint.vue'

const ZTS = TokenStandard.fromCore(Buffer.from('00112233445566778899', 'hex')).toString()

function node(token: { symbol: string; decimals: number } | null) {
  const getToken = vi.fn(async () => token)
  vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getToken } as never)
  return getToken
}

describe('TokenHint', () => {
  afterEach(() => {
    clearTokens()
    vi.restoreAllMocks()
  })
  const hint = async (zts: string) => {
    const w = mount(TokenHint, { props: { zts } })
    await flushPromises()
    const found = w.find('[data-slot="token-hint"]')
    return found.exists() ? found.text() : null
  }

  it('names the token of a typed token standard', async () => {
    const getToken = node({ symbol: 'TEST', decimals: 6 })
    expect(await hint(` ${ZTS} `)).toBe('TEST, 6 decimals')
    expect(getToken).toHaveBeenCalledWith(ZTS)
    expect(await hint('zts1znnxxxxxxxxxxxxx9z4ulx')).toBe('ZNN, 8 decimals')
    expect(await hint(QSR_ZTS.toString())).toBe('QSR, 8 decimals')
    expect(getToken).toHaveBeenCalledTimes(1)
  })

  it('says when the node knows no such token, and nothing for other text', async () => {
    const getToken = node(null)
    expect(await hint(ZTS)).toBe('The node knows no such token.')
    for (const text of ['', 'ZNN', ZTS.slice(0, -1)]) expect(await hint(text)).toBeNull()
    expect(getToken).toHaveBeenCalledTimes(1)
  })
})
