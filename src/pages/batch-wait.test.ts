import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { SettlementExecutor } from 'znn-typescript-sdk'
import { Address, PILLAR_ADDRESS, SETTLEMENT_ADDRESS, SettlementContract } from 'znn-typescript-sdk'
import { GatewayVerificationError, NotFoundError } from 'zeno-client'
import { BLOCK_TIME_SECONDS } from '@/config'
import BatchWait from '@/components/BatchWait.vue'
import ExecutorFees from '@/components/ExecutorFees.vue'
import SendBatchWait from '@/components/SendBatchWait.vue'
import { InterfaceResolver, TxTrackerService, setTrackerFactory, useDomainHeads, useNetwork } from '@/core'
import { AccountService } from '@/core/account-service'
import { GatewayService } from '@/core/gateway-service'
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
/** The batches Settlement holds, and the newest one the gateway has read. */
let batches = 3
let newest: bigint | null = 2n
let executors = [member(), member({ pillarName: 'dev2' })]
let pillars = ['dev1', 'dev2']
let pause: { global: object; domains: object[] } = { global: free, domains: [] }
let periphery: object | null = null
let chainIdentifier = 1
let fails = false
/** Holds the answer for a domain back. */
let slow: { domainId: number; until: Promise<void> } | null = null
const asked: number[] = []
/** The reads that only a late batch needs. */
let further = 0
const DELAY = { znnPerByteOfPayload: 1000n, znnPerByteOfState: 1000n, fallbackDelay: 180 }

beforeEach(() => {
  height = 1040
  backlogSinceHeight = 1000
  batches = 3
  newest = 2n
  executors = [member(), member({ pillarName: 'dev2' })]
  pillars = ['dev1', 'dev2']
  pause = { global: free, domains: [] }
  periphery = DELAY
  further = 0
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
      const since = backlogSinceHeight
      if (slow?.domainId === domainId) await slow.until
      return { domainId, backlogSinceHeight: since, inputCursor: batches === 0 ? null : { nextBatchId: batches } }
    },
    getPauseState: async () => pause,
    getPeripheryConfig: async () => periphery,
    getExecutorSet: async () => ({ list: executors }),
    getActivePillars: async () => (further++, new Set(pillars)),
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
  useNetwork().isChecking.value = false
})

const line = (w: { text(): string }) => w.text().replace(/\s+/g, ' ').trim()

describe('BatchWait', () => {
  async function show(domainId = 1) {
    vi.useFakeTimers()
    const w = mount(BatchWait, { props: { domainId, batches: 3 } })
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
      'Domain 1 has waited 40 momentums, about 7 min, for its next batch. From momentum 1180, in 140 momentums, about 24 min, any registered executor of an active pillar may submit it, not only the one whose turn it is.'
    )
    await momentum(1180)
    expect(line(w)).toBe(
      'Domain 1 has waited 180 momentums, about 30 min, for its next batch. Since momentum 1180 any registered executor of an active pillar may submit it, not only the one whose turn it is.'
    )
    backlogSinceHeight = 0
    await momentum(1190)
    expect(line(w)).toBe('')
  })

  const LATE = 'Domain 1 has waited 40 momentums, about 7 min, for its next batch.'

  it('says so when nobody else, or nobody at all, can submit', async () => {
    executors = [member()]
    expect(line(await show())).toBe(`${LATE} Only one executor of an active pillar is registered, so no other can submit it.`)
    executors = []
    expect(line(await show())).toBe(`${LATE} No executor of an active pillar is registered, so nobody can submit it.`)
  })

  it('promises nothing of an executor whose pillar was revoked', async () => {
    pillars = ['dev1']
    expect(line(await show())).toContain('Only one executor of an active pillar')
  })

  it('says so when no fallback delay is set', async () => {
    periphery = null
    expect(line(await show())).toBe(`${LATE} No fallback delay is set, so only the executor whose turn it is can submit it.`)
  })

  it('names a submit pause as the reason, and asks for nothing else then', async () => {
    pause = { global: { ...free, submitPaused: true, submitEndHeight: 1100 }, domains: [] }
    expect(line(await show())).toBe(`${LATE} A submit pause holds it back, which ends at momentum 1100 at the latest.`)
    expect(further).toBe(0)
  })

  it('asks for the executors only while a batch is late', async () => {
    height = 1010
    const w = await show()
    await momentum(1020)
    expect(line(w)).toBe('')
    expect(further).toBe(0)
    await momentum(1030)
    expect(further).toBe(1)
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

  it('waits for a node that answers slower than the momentums come', async () => {
    let answer = () => {}
    slow = { domainId: 1, until: new Promise((resolve) => { answer = resolve }) }
    const w = await show()
    await momentum(1041)
    await momentum(1042)
    expect(asked).toEqual([1])
    answer()
    await vi.advanceTimersByTimeAsync(0)
    expect(line(w)).toContain('waited 40')
    await momentum(1043)
    expect(line(w)).toContain('waited 43')
  })

  it('leaves the line out while the console follows a node of another network', async () => {
    const w = await show()
    await momentum(1041)
    expect(line(w)).toContain('waited 41')
    chainIdentifier = 69
    const before = asked.length
    await momentum(1042)
    await momentum(1043)
    expect(line(w)).toBe('')
    expect(asked).toHaveLength(before)
    // Back on the first network it goes on, and a domain chosen on another one is that one's.
    chainIdentifier = 1
    await momentum(1044)
    await momentum(1045)
    expect(line(w)).toContain('waited 45')
    chainIdentifier = 69
    await momentum(1046)
    await w.setProps({ domainId: 2 })
    await momentum(1047)
    expect(line(w)).toContain('Domain 2 has waited 47')
  })

  it('drops an answer that comes after the console went to another network', async () => {
    const w = await show()
    await momentum(1041)
    let answer = () => {}
    slow = { domainId: 1, until: new Promise((resolve) => { answer = resolve }) }
    await momentum(1042)
    useNetwork().nodeChainId.value = 69
    await vi.advanceTimersByTimeAsync(0)
    expect(line(w)).toBe('')
    answer()
    await vi.advanceTimersByTimeAsync(0)
    expect(line(w)).toBe('')
    // The dropped read does not hold the next one back.
    slow = null
    useNetwork().nodeChainId.value = 1
    await momentum(1043)
    expect(line(w)).toContain('waited 43')
  })

  it('goes on to the read for a new domain while the one before still runs', async () => {
    const answers: (() => void)[] = []
    const hold = (domainId: number) => (slow = { domainId, until: new Promise((resolve) => { answers.push(resolve) }) })
    hold(1)
    const w = await show()
    hold(2)
    await w.setProps({ domainId: 2 })
    // The end of the old read does not start a second one for the new domain.
    answers[0]()
    await momentum(1041)
    expect(asked).toEqual([1, 2])
    answers[1]()
    await vi.advanceTimersByTimeAsync(0)
    expect(line(w)).toContain('Domain 2 has waited')
  })

  it('leaves the line out at once when the node is lost', async () => {
    const w = await show()
    await momentum(1041)
    useNetwork().nodeChainId.value = null
    await vi.advanceTimersByTimeAsync(0)
    expect(line(w)).toBe('')
  })

  it('shows nothing once Settlement holds a batch that is not accounted for', async () => {
    const w = await show()
    expect(line(w)).toContain('waited 40')
    batches = 4
    await momentum(1041)
    expect(line(w)).toBe('')
    await w.setProps({ batches: 4 })
    expect(line(w)).toContain('waited 41')
  })

  it('goes on after it appeared while the console was changing to another network', async () => {
    useNetwork().nodeChainId.value = 69
    useNetwork().isChecking.value = true
    const w = await show()
    expect(line(w)).toContain('waited 40')
    useNetwork().nodeChainId.value = 1
    useNetwork().isChecking.value = false
    await momentum(1041)
    await momentum(1042)
    expect(line(w)).toContain('waited 42')
  })

  it('asks nothing more once it is gone', async () => {
    const w = await show()
    w.unmount()
    const before = asked.length
    await momentum(1050)
    expect(asked).toHaveLength(before)
  })
})

describe('the page of a send', () => {
  const SEND = result<{ sendHash: string }>('getReceipt success').sendHash

  /** The send block, for domain 7: the receipt's own domain is another one. */
  const block = (over: object = {}) => ({
    toAddress: SETTLEMENT_ADDRESS.toString(),
    data: Buffer.from(SettlementContract.abi.encodeFunctionData('ChunkedInputFinalize', [7, Buffer.alloc(32)]).slice(2), 'hex').toString('base64'),
    ...over,
  })
  let getBlockByHash = vi.fn()
  const answerHead = async (domainId: number) =>
    ({ domainId, status: 'OK', latest: newest === null ? null : { batchId: newest } }) as never
  const heads = (head = answerHead) => vi.spyOn(GatewayService.prototype, 'getHead').mockImplementation(head)

  /** A gateway that answers for the receipt with `getReceipt` and fails the check of one. */
  const gatewayWith = (getReceipt: () => Promise<unknown>) =>
    ({
      client: async () => ({
        getReceipt,
        verifyReceipt: async () => { throw new GatewayVerificationError('zeno_getReceipt', 'receipt proof') },
        subscribe: async () => { throw new Error('HTTP') },
      }),
    }) as never
  const noReceipt = gatewayWith(async () => { throw new NotFoundError('no receipt', -32004) })

  async function send(
    tag: 'pending' | 'latest' | null,
    { sent = {}, node = {}, gateway = noReceipt, head = answerHead }: { sent?: object; node?: object; gateway?: typeof gatewayService; head?: typeof answerHead } = {}
  ) {
    if (tag) useRecordedGateway([altered('getReceipt success', (r) => { r.tag = tag })])
    getBlockByHash = vi.fn(async () => block(node))
    vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getBlockByHash } as never)
    heads(head)
    vi.spyOn(InterfaceResolver, 'getInstance').mockReturnValue({ forContract: async () => null, eventNames: async () => new Map() } as never)
    setTrackerFactory(
      () =>
        new TxTrackerService({
          ledger: { getSend: async () => ({ createsInput: true, received: true, ...sent }) },
          gateway: tag ? gatewayService : gateway,
          sleep: () => new Promise<void>(() => undefined),
          pollIntervalMs: 5000,
        })
    )
    const { wrapper } = await mountAt(`/tx/${SEND}`, [{ path: '/tx/:sendHash', component: TxDetail }])
    open.push(wrapper)
    if (tag) await vi.waitFor(() => expect(wrapper.find('[data-slot="receipt-view"]').exists()).toBe(true))
    for (let i = 0; i < 5; i++) await flushPromises()
    return wrapper
  }

  it.each(['pending', null] as const)('says why the batch is late, with a receipt or without: %s', async (tag) => {
    const w = await send(tag)
    await vi.waitFor(() => expect(w.find('[data-slot="batch-wait"]').text()).toContain('Domain 7 has waited'))
    expect(getBlockByHash).toHaveBeenCalledWith(SEND)
    expect(new Set(asked)).toEqual(new Set([7]))
  })

  it('says it in a domain without a batch too', async () => {
    batches = 0
    newest = null
    const w = await send(null)
    await vi.waitFor(() => expect(w.find('[data-slot="batch-wait"]').exists()).toBe(true))
  })

  it('does not while the gateway has not read every batch, since one of them may hold the send', async () => {
    newest = 1n
    const w = await send(null)
    await vi.waitFor(() => expect(asked).toEqual([7]))
    await flushPromises()
    expect(w.find('[data-slot="batch-wait"]').exists()).toBe(false)
  })

  it('takes a gateway without a batch for one that has read none, and one without an answer for nothing', async () => {
    batches = 1
    newest = null
    const behind = await send(null)
    await vi.waitFor(() => expect(asked).toEqual([7]))
    await flushPromises()
    expect(behind.find('[data-slot="batch-wait"]').exists()).toBe(false)
    behind.unmount()

    batches = 0
    useDomainHeads().heads.value = {}
    const silent = await send(null, { head: async () => { throw new Error('no head') } })
    expect(getBlockByHash).toHaveBeenCalled()
    expect(silent.find('[data-slot="batch-wait"]').exists()).toBe(false)
  })

  it('does not when the gateway cannot say whether there is a receipt', async () => {
    const w = await send(null, { gateway: gatewayWith(async () => { throw new Error('fetch failed') }) })
    expect(w.text()).toContain('fetch failed')
    expect(asked).toEqual([])
  })

  it('does not beside a receipt that failed its check', async () => {
    const w = await send(null, { gateway: gatewayWith(async () => ({ unverified: result('getReceipt success') })) })
    expect(w.text()).toContain('Received')
    expect(w.find('[data-slot="batch-wait"]').exists()).toBe(false)
    expect(asked).toEqual([])
  })

  it('does not once a batch holds the send', async () => {
    const w = await send('latest')
    expect(w.find('[data-slot="batch-wait"]').exists()).toBe(false)
    expect(asked).toEqual([])
  })

  it.each([
    ['is not received yet', { received: false }],
    ['was refused', { refused: true }],
    ['queues no input', { createsInput: false }],
  ])('does not for a send that %s', async (_, sent) => {
    const w = await send(null, { sent })
    expect(w.text()).toContain('Received')
    expect(getBlockByHash).not.toHaveBeenCalled()
    expect(asked).toEqual([])
  })

  it('asks the node again for a send it could not read or does not show yet', async () => {
    vi.useFakeTimers()
    const getBlockByHash = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(null).mockResolvedValue(block())
    vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getBlockByHash } as never)
    heads()
    const w = mount(SendBatchWait, { props: { sendHash: SEND } })
    open.push(w)
    await vi.advanceTimersByTimeAsync(0)
    for (const at of [1041, 1042]) {
      expect(w.text()).toBe('')
      height = at
      await vi.advanceTimersByTimeAsync(TICK)
    }
    expect(w.text()).toContain('Domain 7 has waited')
    height = 1043
    await vi.advanceTimersByTimeAsync(TICK)
    expect(getBlockByHash).toHaveBeenCalledTimes(3)
  })

  it('reads no domain out of a send to another contract', async () => {
    await send(null, { node: { toAddress: PILLAR_ADDRESS.toString() } })
    expect(getBlockByHash).toHaveBeenCalled()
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
    expect(statuses(19047)).toEqual(['Active', 'Missed its turn, back at height 34560 at the latest', 'Status 1'])
    expect(statuses(34560)).toEqual(['Active', 'Active', 'Status 1'])
    useNetwork().nodeChainId.value = 69
    expect(statuses(239)[1]).toBe('Missed its turn, back at height 240 at the latest')
    useNetwork().nodeChainId.value = 73404
    expect(statuses(239)[1]).toBe('Missed its turn in fee epoch 2')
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
