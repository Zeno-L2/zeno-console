import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { SettlementExecutor } from 'znn-typescript-sdk'
import { Address } from 'znn-typescript-sdk'
import { BLOCK_TIME_SECONDS } from '@/config'
import BatchWait from '@/components/BatchWait.vue'
import ExecutorFees from '@/components/ExecutorFees.vue'
import { InterfaceResolver, TxTrackerService, setTrackerFactory, useDomainHeads, useNetwork } from '@/core'
import { SettlementService } from '@/core/settlement-service'
import { ZenonService } from '@/core/zenon-service'
import { altered, result } from '../../test/replay-client'
import { gatewayService, mountAt, useRecordedGateway } from '../../test/helpers'
import Network from './Network.vue'
import TxDetail from './TxDetail.vue'

const TICK = BLOCK_TIME_SECONDS * 1000
const free = { submitPaused: false, relayPaused: false, submitEndHeight: 0, relayEndHeight: 0 }
const member = (over: Partial<SettlementExecutor> = {}) =>
  ({
    pillarName: 'dev1',
    executorAddress: Address.parse('z1qp3yph55qgresyytz83anynr2f4z39x2z3ej3e'),
    registrationHeight: 865,
    status: 0,
    timedOut: false,
    timedOutEpoch: 0,
    ...over,
  }) as SettlementExecutor

let height = 1040
let backlogSinceHeight = 1000
let executors = [member(), member()]
let chainIdentifier = 1
let fails = false
/** Holds the answer for a domain back. */
let slow: { domainId: number; until: Promise<void> } | null = null
const asked: number[] = []

beforeEach(() => {
  height = 1040
  backlogSinceHeight = 1000
  executors = [member(), member()]
  chainIdentifier = 1
  fails = false
  slow = null
  asked.length = 0
  vi.spyOn(ZenonService, 'getInstance').mockReturnValue({
    ensureInitialized: async () => undefined,
    getNodeUrl: () => 'ws://node',
    getZenon: () => ({ ledger: { getFrontierMomentum: async () => ({ height, chainIdentifier }) } }),
  } as never)
  vi.spyOn(SettlementService, 'getInstance').mockReturnValue({
    getDomain: async (domainId: number) => {
      asked.push(domainId)
      if (fails) throw new Error('no answer')
      if (slow?.domainId === domainId) await slow.until
      return { domainId, backlogSinceHeight }
    },
    getPauseState: async () => ({ global: free, domains: [] }),
    getPeripheryConfig: async () => ({ znnPerByteOfPayload: 1000n, znnPerByteOfState: 1000n, fallbackDelay: 180 }),
    getExecutorSet: async () => ({ list: executors }),
    getDomains: async () => ({ count: 0, list: [] }),
    getFeeInfo: async () => null,
    getTimeChallenges: async () => ({ list: [] }),
    getFrontierHeight: async () => height,
  } as never)
})

const open: { unmount(): void }[] = []

afterEach(() => {
  open.splice(0).forEach((w) => w.unmount())
  vi.useRealTimers()
  vi.restoreAllMocks()
  setTrackerFactory(null)
  document.body.innerHTML = ''
  useDomainHeads().heads.value = {}
  useNetwork().currentMomentum.value = 0
  useNetwork().nodeChainId.value = null
})

const line = (w: { text(): string }) => w.text().replace(/\s+/g, ' ').trim()

describe('BatchWait', () => {
  async function show(domainId = 1) {
    vi.useFakeTimers()
    const w = mount(BatchWait, { props: { domainId } })
    open.push(w)
    await vi.advanceTimersByTimeAsync(0)
    return w
  }
  async function momentum(at: number) {
    height = at
    await vi.advanceTimersByTimeAsync(TICK)
  }

  it('says how long the domain waits and from when another executor may submit', async () => {
    const w = await show()
    expect(line(w)).toBe(
      'Domain 1 has waited 40 momentums, about 7 min, for its next batch. From momentum 1180, in 140 momentums, about 24 min, any registered executor may submit it, not only the one whose turn it is.'
    )
    await momentum(1180)
    expect(line(w)).toBe(
      'Domain 1 has waited 180 momentums, about 30 min, for its next batch. Since momentum 1180 any registered executor may submit it, not only the one whose turn it is.'
    )
    backlogSinceHeight = 0
    await momentum(1190)
    expect(line(w)).toBe('')
  })

  it('says so when no other executor is registered', async () => {
    executors = [member()]
    expect(line(await show())).toBe(
      'Domain 1 has waited 40 momentums, about 7 min, for its next batch. Only one executor is registered, so no other can submit it.'
    )
  })

  it('keeps the line through a failed read and asks again', async () => {
    const w = await show()
    fails = true
    await momentum(1050)
    expect(line(w)).toContain('waited 40 momentums')
    fails = false
    await momentum(1060)
    expect(line(w)).toContain('waited 60 momentums')
  })

  it('asks for the new domain at once', async () => {
    const w = await show()
    await w.setProps({ domainId: 2 })
    expect(line(w)).toBe('')
    await vi.advanceTimersByTimeAsync(0)
    expect(line(w)).toContain('Domain 2 has waited')
    expect(asked.at(-1)).toBe(2)
  })

  it('drops a late answer for the domain before', async () => {
    let answer = () => {}
    slow = { domainId: 1, until: new Promise((resolve) => { answer = resolve }) }
    const w = await show()
    await w.setProps({ domainId: 2 })
    await vi.advanceTimersByTimeAsync(0)
    backlogSinceHeight = 900
    answer()
    await vi.advanceTimersByTimeAsync(0)
    expect(line(w)).toContain('Domain 2 has waited 40 momentums')
  })

  it('leaves the line out once the console follows a node of another network', async () => {
    const w = await show()
    await momentum(1041)
    expect(line(w)).toContain('waited 41')
    chainIdentifier = 69
    await momentum(1042)
    await momentum(1043)
    expect(line(w)).toBe('')
  })
})

describe('the page of a send', () => {
  const SEND = result<{ sendHash: string }>('getReceipt success').sendHash

  async function send(tag: 'pending' | 'latest') {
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
    const { wrapper } = await mountAt(`/tx/${SEND}`, [{ path: '/tx/:sendHash', component: TxDetail }])
    open.push(wrapper)
    await vi.waitFor(() => expect(wrapper.find('[data-slot="receipt-view"]').exists()).toBe(true))
    await flushPromises()
    return wrapper
  }

  it('says why the batch is late while no batch holds the send', async () => {
    const w = await send('pending')
    await vi.waitFor(() => expect(w.find('[data-slot="batch-wait"]').text()).toContain('for its next batch'))
  })

  it('does not once a batch holds it', async () => {
    const w = await send('latest')
    expect(w.find('[data-slot="batch-wait"]').exists()).toBe(false)
    expect(asked).toEqual([])
  })
})

describe('ExecutorFees', () => {
  function statuses(at: number) {
    const w = mount(ExecutorFees, {
      props: {
        executors: [member(), member({ pillarName: 'dev2', timedOut: true, timedOutEpoch: 2 }), member({ pillarName: 'dev3', status: 1 })],
        periphery: null,
        fees: null,
        frontierHeight: at,
      },
      global: { stubs: { RouterLink: true } },
    })
    open.push(w)
    return w.findAll('tbody tr').map((r) => r.findAll('td').at(-1)?.text())
  }

  it('does not call an executor active that missed its turn', () => {
    useNetwork().nodeChainId.value = 1
    expect(statuses(19047)).toEqual(['Active', 'Missed its turn, back at height 34560', 'Status 1'])
    expect(statuses(34560)).toEqual(['Active', 'Active', 'Status 1'])
    useNetwork().nodeChainId.value = 69
    expect(statuses(239)[1]).toBe('Missed its turn, back at height 240')
  })

  it('counts from the height the Network page read', async () => {
    height = 34560
    executors = [member({ timedOut: true, timedOutEpoch: 2 })]
    const { wrapper } = await mountAt('/network', [{ path: '/network', component: Network }])
    open.push(wrapper)
    await vi.waitFor(() => expect(wrapper.find('[data-slot="executor-fees"] tbody').text()).toContain('Active'))
    expect(wrapper.text()).not.toContain('Missed its turn')
  })
})
