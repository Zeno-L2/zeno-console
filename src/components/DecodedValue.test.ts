import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h } from 'vue'
import { l1Caller } from 'zeno-client'
import { Address, TooltipProvider } from 'nom-ui-vue'
import { Address as L1Address, QSR_ZTS, TokenStandard, ZNN_ZTS, settlement } from 'znn-typescript-sdk'
import { AccountService } from '@/core'
import { clearTokens } from '@/core/composables/useToken'
import { connectWallet, disconnectWallet } from '@/core/composables/call-test-helpers'
import { useWalletProvider } from '@/core/composables/useWalletProvider'
import DecodedValue from './DecodedValue.vue'

const SENDER = 'z1qpeet8dcjg0m6x6m3tg437wnc42aa2nez2fzth'
const ZTS = TokenStandard.fromCore(Buffer.from('00112233445566778899', 'hex')).toString()
const assetOf = (zts: TokenStandard) => settlement.assetIdFromZts(zts).toString()
const callerOf = (address: string) => l1Caller(L1Address.parse(address)).toString()

function node(token: { symbol: string; decimals: number } | null) {
  const getToken = vi.fn(async () => token)
  vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getToken } as never)
  return getToken
}

async function show(text: string, sender?: string) {
  const w = mount({ render: () => h(TooltipProvider, null, () => h(DecodedValue, { text, sender })) })
  await flushPromises()
  const meaning = w.find('[data-slot="value-meaning"]')
  const address = w.findComponent(Address)
  const shown = { value: w.find('.break-all').text(), address: address.exists() ? address.props('address') : null }
  if (address.exists()) address.element.remove()
  return { ...shown, meaning: meaning.exists() ? meaning.text().replace(/\s+/g, ' ') : null }
}

describe('DecodedValue', () => {
  afterEach(async () => {
    clearTokens()
    await disconnectWallet()
    vi.restoreAllMocks()
  })

  it('names ZNN and QSR by their asset ids without asking the node', async () => {
    const getToken = node(null)
    expect(await show(assetOf(ZNN_ZTS))).toEqual({ value: assetOf(ZNN_ZTS), meaning: 'Token ZNN', address: null })
    expect(await show(assetOf(QSR_ZTS))).toMatchObject({ meaning: 'Token QSR' })
    expect(getToken).not.toHaveBeenCalled()
  })

  it('names another token the node knows, with its address', async () => {
    node({ symbol: 'TEST', decimals: 6 })
    expect(await show(assetOf(TokenStandard.parse(ZTS)))).toMatchObject({ meaning: 'Token TEST', address: ZTS })
  })

  it('says nothing of bytes that are no known token and no account at hand', async () => {
    node(null)
    expect(await show(assetOf(TokenStandard.parse(ZTS)))).toMatchObject({ meaning: null, address: null })
    expect(await show(callerOf(SENDER))).toEqual({ value: callerOf(SENDER), meaning: null, address: null })
  })

  it('names the account of the sender, and that of the connected wallet', async () => {
    node(null)
    expect(await show(callerOf(SENDER), SENDER)).toMatchObject({ meaning: 'Account', address: SENDER })
    await connectWallet()
    const mine = useWalletProvider().address.value as string
    expect(mine).not.toBe(SENDER)
    expect(await show(callerOf(mine), SENDER)).toMatchObject({ meaning: 'Account', address: mine })
  })

  it('shows any other value alone and asks nothing', async () => {
    const getToken = node({ symbol: 'TEST', decimals: 6 })
    for (const text of ['125000000', 'true', '14e66318', `[${assetOf(ZNN_ZTS)}]`, '', 'cd'.repeat(32)]) {
      expect(await show(text, 'not an address')).toEqual({ value: text, meaning: null, address: null })
    }
    expect(getToken).not.toHaveBeenCalled()
  })
})
