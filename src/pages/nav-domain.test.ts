import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { ReceiptResult } from 'zeno-client'
import { WithdrawalReadService, setTrackerFactory, useDomainHeads } from '@/core'
import { useNavDomain } from '@/nav'
import { result } from '../../test/replay-client'
import { mountAt, useFakeClient } from '../../test/helpers'
import OutboxDetail from './OutboxDetail.vue'
import TxDetail from './TxDetail.vue'

const ID = 'ab'.repeat(32)

/** The domain the sidebar points at, read outside the page. */
function sidebar() {
  let domain: ReturnType<typeof useNavDomain> | null = null
  mount({ setup: () => { domain = useNavDomain(); return () => null } })
  return domain as unknown as ReturnType<typeof useNavDomain>
}

describe('the sidebar on a page whose address names no domain', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    setTrackerFactory(null)
    document.body.innerHTML = ''
    useDomainHeads().heads.value = {}
  })

  it('points at the domain of the send once its receipt is here', async () => {
    useFakeClient({})
    let update: (state: unknown) => void = () => undefined
    setTrackerFactory(() => ({ follow: (_hash: string, onUpdate: typeof update) => ((update = onUpdate), () => undefined) }) as never)
    const { wrapper } = await mountAt(`/tx/${ID}`, [{ path: '/tx/:sendHash', component: TxDetail }])
    const domain = sidebar()
    expect(domain.value).toBe(1)
    const receipt = { ...result<ReceiptResult>('getReceipt success'), domainId: 7 }
    update({ sendHash: ID, stage: 'executed', receipt, proof: { state: 'bound' } })
    await flushPromises()
    expect(domain.value).toBe(7)
    wrapper.unmount()
    expect(domain.value).toBe(1)
  })

  it('points at the domain of the outbox message', async () => {
    useFakeClient({})
    const raw = { unverified: { ...result<object>('outbox getOutboxProof 0'), domainId: 7 } }
    vi.spyOn(WithdrawalReadService, 'getInstance').mockReturnValue({ checkProof: async () => ({ checked: false, outboxId: ID, raw }) } as never)
    const { wrapper } = await mountAt(`/outbox/${ID}`, [{ path: '/outbox/:outboxId', component: OutboxDetail }])
    await flushPromises()
    expect(sidebar().value).toBe(7)
    wrapper.unmount()
    expect(sidebar().value).toBe(1)
  })
})
