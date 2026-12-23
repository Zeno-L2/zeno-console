import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { StaleAnswerError } from 'zeno-client'
import { ContractRegistryService, useDomainHeads, useDomains, useNetwork } from '@/core'
import { DEVNET_ADMIN, connectWallet, disconnectWallet, setNodeChain } from '@/core/composables/call-test-helpers'
import { call, decoded, emptyPage, result } from '../../test/replay-client'
import { mountAt, useFakeClient, useFakeNode, useRecordedGateway, useRecordedSettlement } from '../../test/helpers'
import Admin from './Admin.vue'
import ContractDetail from './ContractDetail.vue'
import DomainOverview from './DomainOverview.vue'
import Network from './Network.vue'

const routes = [
  { path: '/network', component: Network },
  { path: '/admin', component: Admin },
  { path: '/domains/:domainId(\\d+)', component: DomainOverview },
  { path: '/contracts/:domainId(\\d+)/:contractId', component: ContractDetail },
]
const emptyQueue = { head: 0, tail: 0, count: 0, list: [] }
const nothing = { count: 0, list: [] }

/** Settlement answers from its recorded state, but the listed values that are read in one pass are none at all. */
const settlementWithNothing = () =>
  useRecordedSettlement({
    'embedded.settlement.getReleaseQueue': emptyQueue,
    'embedded.settlement.getTimeChallengesInfo': nothing,
    'embedded.settlement.getPeripheryConfig': null,
    'embedded.settlement.getExecutorSet': nothing,
  }).settlement

const unreachable = new Error('node unreachable')

describe('a page whose reads have not worked', () => {
  let page: Awaited<ReturnType<typeof mountAt>>['wrapper'] | undefined

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    useFakeNode()
    useNetwork().isConnected.value = true
  })
  afterEach(async () => {
    page?.unmount()
    page = undefined
    useNetwork().isConnected.value = false
    await disconnectWallet()
    await setNodeChain(null)
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  const shown = (slot: string) => page!.find(`[data-slot="${slot}"]`).exists()

  it('claims nothing about the changes, prices and executors on the Network page, and shows none of another node', async () => {
    const claims = ['No administrator change', 'Not set', 'No executor', 'Pending epoch']
    const settlement = settlementWithNothing()
    const fees = vi.spyOn(settlement, 'getFeeInfo').mockRejectedValue(unreachable)
    await useDomains().load()
    page = (await mountAt('/network', routes)).wrapper
    const unread = async () => {
      await vi.waitFor(() => expect(page!.find('p[role="alert"]').text()).toBe('node unreachable'))
      for (const claim of claims) expect(page!.text()).not.toContain(claim)
      expect([shown('challenges-unread'), shown('fees-unread'), shown('pause-global')]).toEqual([true, true, false])
    }
    await unread()

    fees.mockRestore()
    useNetwork().isConnected.value = false
    await flushPromises()
    useNetwork().isConnected.value = true
    await vi.waitFor(() => expect(shown('pause-global')).toBe(true))
    for (const claim of claims) expect(page.text()).toContain(claim)
    expect([shown('challenges-unread'), shown('fees-unread')]).toEqual([false, false])

    vi.spyOn(settlement, 'getFeeInfo').mockRejectedValue(unreachable)
    useNetwork().currentNode.value = 'ws://another.example'
    await unread()
  })

  it('says on the administration page why, claims nothing and still offers a pause', async () => {
    const settlement = settlementWithNothing()
    const challenges = vi.spyOn(settlement, 'getTimeChallenges').mockRejectedValue(unreachable)
    useNetwork().currentNode.value = 'ws://a-third.example'
    await setNodeChain(69)
    // It leaves the real node service behind, which a page that follows the chain would ask.
    Object.assign(useFakeNode(), {
      getZenon: () => ({ ledger: { getFrontierMomentum: async () => ({ height: 1000, chainIdentifier: 69 }) } }),
    })
    await connectWallet(DEVNET_ADMIN)
    page = (await mountAt('/admin', routes)).wrapper
    await vi.waitFor(() => expect(shown('settlement-error')).toBe(true))
    expect(page.find('[data-slot="settlement-error"]').text()).toBe("Settlement's state could not be read: node unreachable")
    expect([shown('challenges-unread'), shown('time-challenges'), shown('pause-panel')]).toEqual([true, false, true])
    page.unmount()

    challenges.mockRestore()
    page = (await mountAt('/admin', routes)).wrapper
    await vi.waitFor(() => expect(shown('time-challenges')).toBe(true))
    expect(page.find('[data-slot="time-challenges"]').text()).toBe('No administrator change is waiting to apply.')
    expect([shown('challenges-unread'), shown('settlement-error')]).toEqual([false, false])
  })

  it("says that no batch was submitted only once it has read them, and shows none of another domain's", async () => {
    useRecordedGateway([3, 4].map((domainId) => emptyPage('zeno_getInputs', { domainId, toBatch: 'latest', limit: 10 })))
    const { settlement } = useRecordedSettlement({ 'embedded.settlement.getReleaseQueue': emptyQueue })
    const recorded = await settlement.getBatches(3, 0, 10)
    let answer: (list: typeof recorded) => void = () => undefined
    const read = vi.spyOn(settlement, 'getBatches').mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await useDomains().load()
    const { wrapper, router } = await mountAt('/domains/3', routes)
    page = wrapper
    expect([shown('batches-unread'), shown('batch-table')]).toEqual([true, false])
    answer({ ...recorded, count: 0, list: [] } as never)
    await flushPromises()
    expect([shown('batches-unread'), shown('batch-table')]).toEqual([false, true])
    expect(page.find('[data-slot="batch-table"]').text()).toBe('No batch has been submitted yet.')

    read.mockRejectedValue(unreachable)
    await router.push('/domains/4')
    await flushPromises()
    expect(page.text()).toContain('node unreachable')
    expect([shown('batches-unread'), shown('batch-table')]).toEqual([false, false])
  })

  describe('of a contract', () => {
    const path = `/contracts/1/${(call('read contract').params as [number, string, { contractId: string }])[2].contractId}`
    let answer: () => void
    let fail: (reason: Error) => void

    beforeEach(() => {
      const view = { ...decoded<object>(result('read contract')), check: { proofs: 1, rootChecked: true, pathsChecked: true } }
      const contract = () =>
        new Promise((resolve, reject) => {
          answer = () => resolve(view)
          fail = reject
        })
      useFakeClient({ contracts: async () => ({ features: {}, interfaceEncodings: [], contract }) })
      const storage = { get: async () => null, set: async () => undefined, remove: async () => undefined }
      vi.spyOn(ContractRegistryService, 'getInstance').mockReturnValue(new ContractRegistryService(storage as never, () => 1))
    })

    const activeTab = () => page!.find('[role="tab"][data-state="active"]').text()

    it('says that it has no interface only once it has been read', async () => {
      page = (await mountAt(`${path}#state`, routes)).wrapper
      expect([shown('contract-unread'), shown('no-interface')]).toEqual([true, false])
      answer()
      await flushPromises()
      expect([shown('contract-unread'), shown('no-interface')]).toEqual([false, true])
    })

    it('keeps a typed key when the contract is read again after a failure', async () => {
      page = (await mountAt(`${path}#state`, routes)).wrapper
      fail(unreachable)
      await flushPromises()
      const key = () => page!.find('#storage-localKey-localKey').element as HTMLInputElement
      await page.find('#storage-localKey-localKey').setValue('0x01')
      expect(shown('no-interface')).toBe(true)

      // A new batch reads the contract again.
      const head = useDomainHeads().heads.value[1]
      useDomainHeads().heads.value = { 1: { ...head, latest: { ...head.latest!, batchId: head.latest!.batchId + 1n } } }
      await flushPromises()
      expect([shown('contract-unread'), shown('no-interface')]).toEqual([true, false])
      expect(key().value).toBe('0x01')
      answer()
      await flushPromises()
      expect([shown('contract-unread'), key().value]).toEqual([false, '0x01'])
    })

    it('leaves no tab empty while it loads, nor when the first answer cannot be checked yet', async () => {
      page = (await mountAt(`${path}#call`, routes)).wrapper
      expect(shown('contract-unread')).toBe(true)
      answer()
      await vi.waitFor(() => expect(activeTab()).toBe('Call'))
      expect(shown('contract-unread')).toBe(false)
      page.unmount()

      page = (await mountAt(`${path}#call`, routes)).wrapper
      fail(new StaleAnswerError('zeno_read', 'Settlement has not finalized batch 3'))
      await vi.waitFor(() => expect(activeTab()).toBe('Overview'))
      expect([shown('contract-unread'), shown('stale-answer')]).toEqual([false, true])
    })
  })
})
