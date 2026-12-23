import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h } from 'vue'
import { Address, TooltipProvider } from 'nom-ui-vue'
import { QSR_ZTS, TokenStandard, settlement } from 'znn-typescript-sdk'
import { AccountService, describeAsset } from '@/core'
import { clearTokens } from '@/core/composables/useToken'
import AssetAmount from './AssetAmount.vue'

const ZTS = TokenStandard.fromCore(Buffer.from('00112233445566778899', 'hex')).toString()
const ASSET = settlement.assetIdFromZts(TokenStandard.parse(ZTS)).toString()
const QSR_ASSET = settlement.assetIdFromZts(QSR_ZTS).toString()

function node(token: { symbol: string; decimals: number } | null) {
  const getToken = vi.fn(async () => token)
  vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getToken } as never)
  return getToken
}

async function show(assetId: string, amount: string | null, props: Record<string, unknown> = {}) {
  const w = mount({ render: () => h(TooltipProvider, null, () => h(AssetAmount, { asset: describeAsset(assetId, amount), ...props })) })
  await flushPromises()
  const address = w.findComponent(Address)
  // The visible text: `Amount` hides trailing zeros that only keep its width.
  w.findAll('.invisible').forEach((e) => e.element.remove())
  return { text: w.find('[data-slot="asset-amount"]').text().replace(/\s+/g, ' '), zts: address.exists() ? address.props('address') : null }
}

describe('AssetAmount', () => {
  afterEach(() => {
    clearTokens()
    vi.restoreAllMocks()
  })

  it.each([
    ['1500000', 6, '1.5TEST'],
    ['1500000', 0, '1,500,000TEST'],
    ['1', 8, '0.00000001TEST'],
    ['1123456789012345678', 18, '1.123456789012345678TEST'],
  ])('shows %s base units of a token with %i decimals as %s, with its address', async (amount, decimals, text) => {
    node({ symbol: 'TEST', decimals })
    const shown = await show(ASSET, amount)
    expect(shown.text.startsWith(text)).toBe(true)
    expect(shown.zts).toBe(ZTS)
  })

  it('shows the base units as such while the token is not known, with its address', async () => {
    node(null)
    const shown = await show(ASSET, '1500000')
    expect(shown.text).toContain('1500000 base units')
    expect(shown.zts).toBe(ZTS)
  })

  it('shows ZNN and QSR without an address and without asking the node', async () => {
    const getToken = node(null)
    expect(await show(QSR_ASSET, '250000000')).toEqual({ text: '2.5QSR', zts: null })
    expect(getToken).not.toHaveBeenCalled()
  })

  it('keeps the space that lines amounts up only in a table', async () => {
    node(null)
    const space = async (props: Record<string, unknown>) => {
      const w = mount({ render: () => h(TooltipProvider, null, () => h(AssetAmount, { asset: describeAsset(QSR_ASSET, '250000000'), ...props })) })
      await flushPromises()
      return w.find('.invisible').exists()
    }
    expect(await space({})).toBe(true)
    expect(await space({ inline: true })).toBe(false)
  })

  it('shows an asset that is no token, and a malformed amount, with what names the asset', async () => {
    const getToken = node(null)
    const id = '11'.repeat(32)
    expect((await show(id, '777')).text).toContain('777 base units')
    expect((await show(id, '777')).zts).toBe(id)
    expect(getToken).not.toHaveBeenCalled()
    expect((await show(ASSET, '12x')).text).toContain('Malformed amount')
    expect((await show(ASSET, '12x')).text).not.toContain('base units')
    expect((await show(ASSET, '12x')).zts).toBe(ZTS)
  })

  it('leaves the address out where another column shows it', async () => {
    node({ symbol: 'TEST', decimals: 6 })
    expect(await show(ASSET, '1500000', { hideAddress: true })).toEqual({ text: '1.5TEST', zts: null })
  })
})
