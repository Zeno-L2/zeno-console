import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h } from 'vue'
import { TooltipProvider } from 'nom-ui-vue'
import { TokenStandard, ZNN_ZTS, settlement } from 'znn-typescript-sdk'
import { createMemoryHistory, createRouter } from 'vue-router'
import { AccountService } from '@/core'
import type { CustodyRow } from '@/core'
import { clearTokens } from '@/core/composables/useToken'
import CustodyTable from './CustodyTable.vue'

const TEST = TokenStandard.fromCore(Buffer.from('00112233445566778899', 'hex'))
const row = (zts: TokenStandard, maxBatchWithdrawal: bigint): CustodyRow => ({
  domainId: 1,
  assetId: settlement.assetIdFromZts(zts).toString(),
  zts: zts.toString(),
  info: { totalDeposited: 1_500_000n, pendingWithdrawalReserve: 0n, totalReleased: 20_000_000n, maxBatchWithdrawal } as CustodyRow['info'],
  queueDepth: 0,
})

describe('CustodyTable', () => {
  afterEach(() => {
    clearTokens()
    vi.restoreAllMocks()
  })

  it('shows each amount and the limit in the units of the token, with the address of another token once', async () => {
    vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getToken: async () => ({ symbol: 'TEST', decimals: 6 }) } as never)
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:p(.*)*', component: { render: () => null } }] })
    const w = mount({ render: () => h(TooltipProvider, null, () => h(CustodyTable, { rows: [row(ZNN_ZTS, 100_000_000_000n), row(TEST, 2n ** 256n - 1n)] })) }, { global: { plugins: [router] } })
    await flushPromises()
    w.findAll('.invisible').forEach((e) => e.element.remove())
    const [znn, test] = w.findAll('tbody tr').map((r) => r.findAll('td').map((c) => c.text()))
    expect(znn.slice(1, 5)).toEqual(['ZNN', '0.015ZNN', '0ZNN', '0.2ZNN'])
    expect(test.slice(2, 5)).toEqual(['1.5TEST', '0TEST', '20TEST'])
    expect(test[1]).toMatch(/^zts1/)
    expect([znn[5], test[5]]).toEqual(['1,000ZNN', 'None'])
  })
})
