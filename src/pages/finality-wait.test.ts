import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { effectScope, nextTick, ref } from 'vue'
import { BLOCK_TIME_SECONDS } from '@/config'
import FinalAt from '@/components/FinalAt.vue'
import { InterfaceResolver, TxTrackerService, WithdrawalReadService, setTrackerFactory, useDomainHeads, useNetwork } from '@/core'
import type { Withdrawal } from '@/core'
import { useFinalizeHeight } from '@/core/composables/useFinalizeHeight'
import { setWithdrawalService } from '@/core/composables/useWithdrawals'
import { SettlementService } from '@/core/settlement-service'
import type { WithdrawalService } from '@/core/withdrawal-service'
import { ZenonService } from '@/core/zenon-service'
import { altered, outboxSettlement, result } from '../../test/replay-client'
import { fixture } from '../../test/rpc-fixture'
import { gatewayService, mountAt as mountPage, useRecordedGateway, useRecordedSettlement } from '../../test/helpers'
import BatchDetail from './BatchDetail.vue'
import OutboxDetail from './OutboxDetail.vue'
import TxDetail from './TxDetail.vue'
import Withdrawals from './Withdrawals.vue'

const TICK = BLOCK_TIME_SECONDS * 1000
const open: { unmount(): void }[] = []

/** Mounts a page that the end of the test takes down, since a page left behind keeps its momentum poll. */
async function mountAt(...args: Parameters<typeof mountPage>) {
  const { wrapper } = await mountPage(...args)
  open.push(wrapper)
  return wrapper
}

let frontier = 1000
let chainIdentifier = 69

/** The user's node: its frontier, and one answer for every batch. */
function node(getBatch: SettlementService['getBatch'] = async () => ({ finalizeAtHeight: 9640 }) as never) {
  vi.spyOn(ZenonService, 'getInstance').mockReturnValue({
    ensureInitialized: async () => undefined,
    getNodeUrl: () => 'ws://node',
    getZenon: () => ({ ledger: { getFrontierMomentum: async () => ({ height: frontier, chainIdentifier }) } }),
  } as never)
  vi.spyOn(SettlementService, 'getInstance').mockReturnValue({ getBatch } as never)
}

const text = (w: { find(s: string): { text(): string } }) => w.find('[data-slot="final-at"]').text().replace(/\s+/g, ' ')
const WAIT = 'Final at momentum 9640, in 8640 momentums, about 24 hours'

beforeEach(() => {
  frontier = 1000
  chainIdentifier = 69
})

afterEach(() => {
  open.splice(0).forEach((w) => w.unmount())
  vi.useRealTimers()
  vi.restoreAllMocks()
  setTrackerFactory(null)
  setWithdrawalService(null)
  document.body.innerHTML = ''
  useDomainHeads().heads.value = {}
  useNetwork().currentMomentum.value = 0
  useNetwork().nodeChainId.value = null
})

describe('the wait for finality', () => {
  const SEND = result<{ sendHash: string }>('getReceipt success').sendHash
  async function send(tag: 'pending' | 'latest' | 'finalized') {
    useRecordedGateway([altered('getReceipt success', (r) => { r.tag = tag })])
    vi.spyOn(InterfaceResolver, 'getInstance').mockReturnValue({ forContract: async () => null, eventNames: async () => new Map() } as never)
    setTrackerFactory(
      () =>
        new TxTrackerService({
          ledger: { getSend: async () => ({ createsInput: true, received: true }) },
          gateway: gatewayService,
          sleep: () => new Promise<void>(() => undefined),
          pollIntervalMs: 5000,
        })
    )
    const wrapper = await mountAt(`/tx/${SEND}`, [{ path: '/tx/:sendHash', component: TxDetail }])
    await vi.waitFor(() => expect(wrapper.find('[data-slot="receipt-view"]').exists()).toBe(true))
    await flushPromises()
    return wrapper
  }

  it('shows on the page of a send whose batch is accepted', async () => {
    node()
    const w = await send('latest')
    expect(w.text()).toContain('SubmittedDone')
    await vi.waitFor(() => expect(text(w)).toBe(WAIT))
  })

  it('does not show before Settlement holds the batch', async () => {
    const getBatch = vi.fn(async () => null)
    node(getBatch)
    const w = await send('pending')
    expect(w.find('[data-slot="final-at"]').exists()).toBe(false)
    expect(getBatch).not.toHaveBeenCalled()
  })

  it('shows for each listed withdrawal that waits, and for no other', async () => {
    node()
    const row = (id: string, state: Withdrawal['state'], finalizeAtHeight?: number) => ({
      state,
      finalizeAtHeight,
      item: { outboxId: id.repeat(32), kind: 'L1_WITHDRAWAL', batchId: 5n, recipient: null, assetId: '00'.repeat(32), amount: '1' },
    })
    setWithdrawalService({
      list: async () => ({ withdrawals: [row('01', 'awaitingFinality', 9640), row('02', 'relayable', 900), row('03', 'pending')], more: false }),
      relayPaused: async () => false,
      hasQueued: async () => false,
    } as unknown as WithdrawalService)
    const w = await mountAt('/withdrawals', [{ path: '/withdrawals', component: Withdrawals }])
    await vi.waitFor(() => expect(text(w)).toBe(WAIT))
    expect(w.findAll('[data-slot="final-at"]')).toHaveLength(1)
    expect(w.find('tr[data-state="awaitingFinality"] [data-slot="final-at"]').exists()).toBe(true)
  })

  it('shows on the page of a withdrawal', async () => {
    node()
    useRecordedGateway([], outboxSettlement())
    const id = result<{ outboxId: string }>('outbox getOutboxProof 0').outboxId
    const service = new WithdrawalReadService({ gateway: gatewayService, reads: {} as never })
    const state = vi.spyOn(service, 'withdrawalState').mockResolvedValue('awaitingFinality')
    vi.spyOn(WithdrawalReadService, 'getInstance').mockReturnValue(service)
    const show = async () => {
      const wrapper = await mountAt(`/outbox/${id}`, [{ path: '/outbox/:outboxId', component: OutboxDetail }])
      await vi.waitFor(() => expect(wrapper.find('[data-slot="withdrawal-state"]').exists()).toBe(true))
      await flushPromises()
      return wrapper
    }
    const waiting = await show()
    await vi.waitFor(() => expect(text(waiting)).toBe(WAIT))

    state.mockResolvedValue('released')
    const released = await show()
    expect(released.find('[data-slot="final-at"]').exists()).toBe(false)
  })

  it.each([
    [false, 'Finalizes at9640, in 8640 momentums, about 24 hours'],
    [true, 'Finalized at9640'],
  ])('shows on the page of a batch until it is final: %s', async (isFinalized, expected) => {
    node()
    useRecordedGateway()
    useRecordedSettlement({
      'embedded.settlement.getBatch': { ...fixture.batch, domainId: 1, batchId: 3, isFinalized, finalizeAtHeight: 9640 },
    })
    const w = await mountAt('/batches/1/3', [{ path: '/batches/:domainId(\\d+)/:batchId(\\d+)', component: BatchDetail }])
    await vi.waitFor(() => expect(w.find('[data-slot="batch-l1"]').text().replace(/\s+/g, ' ')).toContain(expected))
    expect(w.find('[data-slot="final-at"]').exists()).toBe(!isFinalized)
  })

  it('reads the batch and the withdrawal again once the height is reached', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    node()
    useRecordedGateway([], outboxSettlement())
    const entry = { ...fixture.batch, domainId: 1, batchId: 3, isFinalized: false, finalizeAtHeight: 1001 }
    useRecordedSettlement({ 'embedded.settlement.getBatch': entry })
    const id = result<{ outboxId: string }>('outbox getOutboxProof 0').outboxId
    const service = new WithdrawalReadService({ gateway: gatewayService, reads: {} as never })
    const state = vi.spyOn(service, 'withdrawalState').mockResolvedValue('awaitingFinality')
    vi.spyOn(WithdrawalReadService, 'getInstance').mockReturnValue(service)
    vi.spyOn(SettlementService.getInstance(), 'getBatch').mockImplementation(async () => ({ ...entry }) as never)

    const batch = await mountAt('/batches/1/3', [{ path: '/batches/:domainId(\\d+)/:batchId(\\d+)', component: BatchDetail }])
    const outbox = await mountAt(`/outbox/${id}`, [{ path: '/outbox/:outboxId', component: OutboxDetail }])
    await vi.waitFor(() => expect(batch.find('[data-slot="final-at"]').exists() && outbox.find('[data-slot="final-at"]').exists()).toBe(true))

    entry.isFinalized = true
    state.mockResolvedValue('relayable')
    frontier = 1001
    await vi.advanceTimersByTimeAsync(TICK)
    await vi.waitFor(() => expect(batch.find('[data-slot="batch-l1"]').text()).toContain('Finalized at'))
    await vi.waitFor(() => expect(outbox.find('[data-slot="withdrawal-state"]').text()).toBe('Ready to relay'))
    expect(outbox.find('[data-slot="final-at"]').exists()).toBe(false)
  })
})

describe('FinalAt', () => {
  const reached = vi.fn()

  /** Mounts it at height 1003 and moves the frontier with `momentum`. */
  async function show() {
    vi.useFakeTimers()
    node()
    reached.mockClear()
    const w = mount(FinalAt, { props: { height: 1003, onReached: reached } })
    open.push(w)
    const atFirst = w.text()
    await vi.advanceTimersByTimeAsync(0)
    const momentum = async (height = frontier + 1) => {
      frontier = height
      await vi.advanceTimersByTimeAsync(TICK)
      return w.text().replace(/\s+/g, ' ')
    }
    return { w, atFirst, momentum }
  }

  it('counts down from the first answer of the node, then leaves the height and calls once for a new read', async () => {
    const { w, atFirst, momentum } = await show()
    expect(atFirst).not.toContain('momentums')
    expect(w.text()).toContain('in 3 momentums, about 1 min')
    expect(await momentum()).toContain('in 2 momentums')
    expect(await momentum()).toContain('in 1 momentums')
    expect(reached).not.toHaveBeenCalled()
    expect(await momentum()).toBe('Final at momentum 1003')
    expect(await momentum()).toBe('Final at momentum 1003')
    expect(reached).toHaveBeenCalledTimes(1)
  })

  it('calls for a new read when the height is passed already', async () => {
    frontier = 1010
    const { w } = await show()
    expect(w.text()).not.toContain('momentums')
    expect(reached).toHaveBeenCalledTimes(1)
  })

  it('does not measure the height of one network against the frontier of another', async () => {
    const { w, momentum } = await show()
    chainIdentifier = 1
    expect(await momentum(5000)).toBe('Final at momentum 1003')
    expect(reached).not.toHaveBeenCalled()

    // The page has read the batch of the new network.
    await w.setProps({ height: 6000 })
    expect(w.text()).toContain('in 1000 momentums')

    // And without a frontier at all.
    useNetwork().nodeChainId.value = null
    await nextTick()
    expect(w.text()).not.toContain('momentums')
  })
})

describe('WithdrawalReadService.list', () => {
  it('gives the height of each batch Settlement holds', async () => {
    const item = (outboxId: string, batchId: bigint) => ({ outboxId: outboxId.repeat(32), kind: 'L1_WITHDRAWAL', batchId })
    const service = new WithdrawalReadService({
      gateway: {
        client: async () => ({ getOutbox: async () => ({ unverified: { items: [item('01', 5n), item('02', 6n)], nextCursor: null } }) }) as never,
      },
      reads: {
        isOutboxProcessed: async () => false,
        getReleaseQueue: async () => ({ list: [] }) as never,
        getPauseState: async () => ({ global: null, domains: [] }) as never,
        getFrontierHeight: async () => 1000,
        getBatch: async (_, batchId) => (batchId === 5n ? ({ finalizeAtHeight: 9640 } as never) : null),
      },
    })
    const { withdrawals } = await service.list(1)
    expect(withdrawals.map((w) => [w.state, w.finalizeAtHeight])).toEqual([
      ['awaitingFinality', 9640],
      ['pending', undefined],
    ])
  })
})

describe('useFinalizeHeight', () => {
  const run = () => {
    const batchId = ref(5n)
    const scope = effectScope()
    return { batchId, scope, height: scope.run(() => useFinalizeHeight(() => 1, () => batchId.value))! }
  }

  it('asks again with the next momentum after a failed read and after one that finds no batch', async () => {
    vi.useFakeTimers()
    const getBatch = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ finalizeAtHeight: 9640 })
    node(getBatch)
    const { scope, height } = run()
    await vi.advanceTimersByTimeAsync(0)
    expect(getBatch).toHaveBeenCalledTimes(1)
    for (const calls of [2, 3, 3]) {
      frontier++
      await vi.advanceTimersByTimeAsync(TICK)
      expect(getBatch).toHaveBeenCalledTimes(calls)
    }
    expect(height.value).toBe(9640)
    scope.stop()
  })

  it('forgets the height with the batch, and drops a late answer for the one before', async () => {
    const answers = new Map<bigint, (v: unknown) => void>()
    node((_, batchId) => new Promise((resolve) => answers.set(batchId, resolve as never)))
    const { batchId, scope, height } = run()
    batchId.value = 6n
    await flushPromises()
    answers.get(6n)!({ finalizeAtHeight: 9700 })
    answers.get(5n)!({ finalizeAtHeight: 9640 })
    await flushPromises()
    expect(height.value).toBe(9700)
    batchId.value = 7n
    await flushPromises()
    expect(height.value).toBeNull()
    scope.stop()
  })
})
