import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { Address, BlockTypeEnum, Hash, SETTLEMENT_ADDRESS, SettlementContract, ZNN_ZTS } from 'znn-typescript-sdk'
import { NotFoundError, ZenoWriter, merkleRoot } from 'zeno-client'
import type { ReceiptResult } from 'zeno-client'
import { ContractRegistryService, InterfaceResolver, TxTrackerService, setTrackerFactory } from '@/core'
import { STORAGE_KEY_DEPLOY_JOURNALS } from '@/core/deploy-service'
import { useDomainHeads } from '@/core'
import { altered, call, finalizeSend, result, settlementOf } from '../../test/replay-client'
import type { RecordedCall } from '../../test/replay-client'
import { MissingSendError, NODE_BEHIND_LIMIT_MS } from '@/core/tx-tracker-service'
import { BURN_OUTBOX_ROOT, burnEntry, burnJson } from '../../test/burn'
import { gatewayService, mountAt, useRecordedGateway } from '../../test/helpers'
import TxDetail from './TxDetail.vue'

const routes = [{ path: '/tx/:sendHash', component: TxDetail }]
const receipt = result<ReceiptResult>('getReceipt success')
const SEND = receipt.sendHash
const BUNDLE = call('getReceiptSidecar').params[0] as string

const noInterface = () =>
  vi.spyOn(InterfaceResolver, 'getInstance').mockReturnValue({ forContract: vi.fn(async () => null), eventNames: async () => new Map() } as never)

/** A tracker over the given gateway whose poll never wakes on its own. */
function tracker(
  gateway: ConstructorParameters<typeof TxTrackerService>[0]['gateway'],
  block: { received: boolean } | null = { received: true },
  deps: Partial<ConstructorParameters<typeof TxTrackerService>[0]> = {}
) {
  setTrackerFactory(
    () =>
      new TxTrackerService({
        ledger: { getSend: async () => block && { createsInput: true, ...block } },
        gateway,
        sleep: () => new Promise<void>(() => undefined),
        pollIntervalMs: 5000,
        ...deps,
      })
  )
}

async function render(url = `/tx/${SEND}`) {
  const { wrapper } = await mountAt(url, routes)
  await vi.waitFor(() => expect(wrapper.find('[data-slot="receipt-view"], [role="alert"]').exists()).toBe(true))
  await flushPromises()
  return wrapper
}

describe('TxDetail', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    setTrackerFactory(null)
    document.body.innerHTML = ''
    useDomainHeads().heads.value = {}
  })

  it('passes the recorded ChunkedInputFinalize receipt through the replayed client and reaches Submitted (Settlement built from the gateway answers)', async () => {
    useRecordedGateway()
    noInterface()
    tracker(gatewayService)
    const w = await render()
    for (const title of ['Published', 'Received', 'Executed', 'Submitted', 'Finalized']) expect(w.text()).toContain(title)
    expect(w.text()).toContain('SubmittedDone')
    expect(w.text()).toContain('SUCCESS')
    expect(w.find('[data-slot="receipt-view"] [data-slot="verification-badge"]').attributes('data-state')).toBe('verified')
    expect(w.text()).toContain('Batch 0')
    expect(w.find('[data-slot="receipt-check-failed"]').exists()).toBe(false)
    expect(w.find('[data-slot="receipt-check-waiting"]').exists()).toBe(false)
    expect(w.text()).not.toContain('(unchecked)')
    expect(w.find('a[href="/batches/1/0"]').exists()).toBe(true)
    expect(w.find(`a[href="/address/${receipt.sender}?domain=1"]`).exists()).toBe(true)
    w.unmount()
  })

  it('saves the contract of a deploy sent from this browser once its receipt is checked', async () => {
    useRecordedGateway()
    tracker(gatewayService)
    const steps = [{ id: 'finalize', kind: 'finalize', status: 'published', hash: SEND }]
    const journal = { id: 'j', kind: 'deploy', domainId: 1, deployer: receipt.sender, codeHash: 'cc'.repeat(32), createdAt: 1, steps }
    localStorage.setItem(STORAGE_KEY_DEPLOY_JOURNALS, JSON.stringify({ j: journal }))
    const w = await render()
    const registry = ContractRegistryService.getInstance()
    await vi.waitFor(async () => expect(await registry.list(1)).toMatchObject([{ contractId: receipt.receipt.contractId, sourceCodeHash: 'cc'.repeat(32) }]))
    w.unmount()
    localStorage.clear()
  })

  it('shows a pending badge for a pending receipt whose batch Settlement does not hold', async () => {
    const unverified: RecordedCall = altered('getReceipt success', (r) => {
      r.verified = false
      r.tag = 'pending'
    })
    useRecordedGateway([unverified], settlementOf({}))
    noInterface()
    tracker(gatewayService)
    const w = await render()
    expect(w.find('[data-slot="receipt-view"] [data-slot="verification-badge"]').attributes('data-state')).toBe('pending')
    expect(w.text()).toContain('Gas used (unchecked)')
    expect(w.text()).toContain('SUCCESS (unchecked)')
    expect(w.text()).toContain('read at pending (unchecked)')
    expect(w.text()).not.toContain('Domain (unchecked)')
    expect(w.text()).not.toContain('Sender (unchecked)')
    w.unmount()
  })

  it('shows an inconsistent badge and the banner when the domain head is INCONSISTENT', async () => {
    const head: RecordedCall = altered('getHead', (r) => {
      r.status = 'INCONSISTENT'
    })
    useRecordedGateway([head])
    noInterface()
    tracker(gatewayService)
    const w = await render()
    await vi.waitFor(() => expect(w.find('[data-slot="inconsistent-banner"]').exists()).toBe(true))
    expect(w.find('[data-slot="receipt-view"] [data-slot="verification-badge"]').attributes('data-state')).toBe('inconsistent')
    w.unmount()
  })

  it('resolves the interface by the receipt domain and contract', async () => {
    const other = { ...structuredClone(receipt), domainId: 7 } as ReceiptResult
    useRecordedGateway()
    const get = vi.fn(async () => null)
    vi.spyOn(InterfaceResolver, 'getInstance').mockReturnValue({ forContract: get, eventNames: async () => new Map() } as never)
    tracker({
      client: async () => ({ getReceipt: async () => ({ unverified: other }), verifyReceipt: async () => true, subscribe: async () => { throw new Error('http') } }),
    } as never)
    const w = await render()
    expect(get).toHaveBeenCalledWith(7, receipt.receipt.contractId)
    expect(w.find('a[href="/batches/7/0"]').exists()).toBe(true)
    w.unmount()
  })

  it('shows the stages and no receipt before the gateway has executed the send', async () => {
    useRecordedGateway()
    noInterface()
    tracker(
      {
        client: async () => ({
          getReceipt: async () => {
            throw new NotFoundError('not found', -32004)
          },
          subscribe: async () => {
            throw new Error('http')
          },
        }),
      } as never,
      { received: false }
    )
    const { wrapper } = await mountAt(`/tx/${SEND}`, routes)
    await flushPromises()
    expect(wrapper.text()).toContain('Published')
    expect(wrapper.find('[data-slot="receipt-view"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('rejects an id that is not 64 hex characters and reads nothing', async () => {
    const getReceipt = vi.fn()
    tracker({ client: async () => ({ getReceipt, subscribe: async () => undefined }) } as never)
    const { wrapper } = await mountAt('/tx/not-a-hash', routes)
    await flushPromises()
    expect(wrapper.text()).toContain('Not a send hash')
    expect(wrapper.find('[data-slot="receipt-view"]').exists()).toBe(false)
    expect(getReceipt).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('accepts an upper-case hash by reading it as lower case', async () => {
    useRecordedGateway()
    noInterface()
    tracker(gatewayService)
    const w = await render(`/tx/${SEND.toUpperCase()}`)
    expect(w.find('[data-slot="receipt-view"]').exists()).toBe(true)
    w.unmount()
  })

  it('verifies a receipt whose outbox holds an L1 burn and reaches Submitted (built from CV-CUSTODY-7)', async () => {
    // The recorded gateway holds no burn. This receipt is built from
    // the executor's CV-CUSTODY-7 vector: the send, the input and the
    // receipt leaf.
    const sendHash = '670534b4d745f02e7c132279513428e383eddb32b31cf65c5868daf324825c36'
    const leaf = Buffer.from(
      '0001000000000000048c6f8520541a72b284219d3b1848273d7a334a67cb29e134e0a95b8e2f234e6d430000000000000002' +
        '333333333333333333333333333333333333333333333333333333333333333342fc3dad66dfe7bf1c8ac57030f6e4e10c749d9621a96cf615f37f5e8fef2dc7' +
        '00000000000000a78900000000531115dc32f8aa769848c4f3041e5867f15962262196b418ca2354cf29ddaca7' +
        '0000000000000000000000000000000000000000000000000000000000000000' +
        '0000000000000000000000000000000000000000000000000000000000000000' +
        '00000000' +
        BURN_OUTBOX_ROOT +
        '00000001',
      'hex'
    )
    const daHash = 'dd'.repeat(32)
    const sidecar = Buffer.from(new ZenoWriter().list([leaf], (w, l) => w.bytes(l)).finish()).toString('hex')
    const target = '33'.repeat(32)
    const receiptResult = {
      domainId: 1,
      batchId: '2',
      verified: true,
      tag: 'latest',
      globalInputIndex: '1164',
      sendHash,
      sender: receipt.sender,
      receipt: {
        inputIndex: '1164',
        inputHash: '6f8520541a72b284219d3b1848273d7a334a67cb29e134e0a95b8e2f234e6d43',
        batchId: '2',
        contractId: target,
        codeHash: '42fc3dad66dfe7bf1c8ac57030f6e4e10c749d9621a96cf615f37f5e8fef2dc7',
        status: 'SUCCESS',
        gasUsed: '42889',
        abortCode: 0,
        stateDiffHash: '531115dc32f8aa769848c4f3041e5867f15962262196b418ca2354cf29ddaca7',
        returnHash: '00'.repeat(32),
        eventRoot: '00'.repeat(32),
        eventCount: 0,
        outboxRoot: BURN_OUTBOX_ROOT,
        outboxCount: 1,
      },
      returnData: '',
      events: [],
      outbox: [burnJson],
      input: {
        kind: 'CallL2',
        inputKind: 0,
        sourceAccountBlockHash: sendHash,
        targetContract: target,
        plasmaLimit: '10000000',
        depositAsset: '00'.repeat(32),
        depositAmount: '0',
        payload: '',
      },
    }
    const recordings: RecordedCall[] = [
      { name: 'burn receipt', method: 'zeno_getReceipt', params: [sendHash], response: { result: receiptResult } },
      {
        name: 'burn sidecar',
        method: 'zeno_getReceiptSidecar',
        params: [daHash],
        response: { result: { domainId: 1, batchId: '2', verified: true, daHash, sidecar } },
      },
    ]
    const send = {
      blockType: BlockTypeEnum.UserSend,
      address: Address.parse(receipt.sender),
      toAddress: SETTLEMENT_ADDRESS,
      tokenStandard: ZNN_ZTS,
      amount: 0n,
      data: Uint8Array.from(Buffer.from(SettlementContract.encodeCall('CallL2', [1, '0x' + target, 10000000, '0x']).replace(/^0x/, ''), 'hex')),
    }
    const entry = burnEntry({ receiptRoot: merkleRoot([leaf]), daHash: Hash.parse(daHash) })
    useRecordedGateway(recordings, settlementOf({ 2: entry }, { nextBatchId: 3 }), async () => send)
    noInterface()
    tracker(gatewayService)
    const w = await render(`/tx/${sendHash}`)
    expect(w.text()).toContain('SubmittedDone')
    expect(w.find('[data-slot="receipt-view"] [data-slot="verification-badge"]').attributes('data-state')).toBe('verified')
    expect(w.text()).toContain('This input emitted 1 outbox message')
    expect(w.text()).not.toContain('(unchecked)')
    w.unmount()
  })

  describe('receipt check', () => {
    const step = (w: Awaited<ReturnType<typeof render>>) => w.find('li[aria-current="step"]').text()
    const badge = (w: Awaited<ReturnType<typeof render>>) =>
      w.find('[data-slot="receipt-view"] [data-slot="verification-badge"]').attributes('data-state')
    const alertOf = (w: Awaited<ReturnType<typeof render>>, slot: string) => w.find(`[data-slot="${slot}"]`)
    const run = async (
      extra: RecordedCall[] = [],
      roots?: Parameters<typeof useRecordedGateway>[1],
      sends?: Parameters<typeof useRecordedGateway>[2],
      url?: string,
      deps?: Parameters<typeof tracker>[2]
    ) => {
      useRecordedGateway(extra, roots, sends)
      noInterface()
      tracker(gatewayService, undefined, deps)
      return render(url)
    }

    it('fails a tampered receipt and stays at the node stage', async () => {
      const w = await run([altered('getReceipt success', (r) => { r.receipt.gasUsed = '1' })])
      expect(badge(w)).toBe('inconsistent')
      expect(alertOf(w, 'receipt-check-failed').text()).toContain('gasUsed')
      expect(step(w)).toContain('Executed')
      expect(w.text()).toContain('Sender (unchecked)')
      w.unmount()
    })

    it('fails a receipt the gateway returns for another send', async () => {
      const other = '05ee' + '0'.repeat(60)
      const swapped = { ...altered('getReceipt success', (r) => { r.sendHash = other }), params: [other] }
      const proof = { ...call('getReceiptProof'), params: [other] }
      const w = await run([swapped, proof], undefined, async () => finalizeSend(1), `/tx/${other}`)
      expect(alertOf(w, 'receipt-check-failed').text()).toContain('is not the ChunkedInputFinalize of this send and payload')
      w.unmount()
    })

    it('waits when the sidecar is missing', async () => {
      const missing: RecordedCall = {
        name: 'sidecar missing',
        method: 'zeno_getReceiptSidecar',
        params: [BUNDLE],
        response: { error: { code: -32004, message: 'sidecar not found' } },
      }
      const w = await run([missing])
      expect(badge(w)).toBe('pending')
      expect(alertOf(w, 'receipt-check-waiting').text()).toContain("did not serve batch 0's receipt data")
      expect(alertOf(w, 'receipt-check-failed').exists()).toBe(false)
      expect(w.text()).toContain('Gas used (unchecked)')
      expect(w.text()).not.toContain('Domain (unchecked)')
      w.unmount()
    })

    it('fails when the sidecar is still missing after the limit', async () => {
      const missing: RecordedCall = {
        name: 'sidecar missing',
        method: 'zeno_getReceiptSidecar',
        params: [BUNDLE],
        response: { error: { code: -32004, message: 'sidecar not found' } },
      }
      // The first poll ends at once and the second reads the clock 2 minutes later.
      let polls = 0
      let reads = 0
      const w = await run([missing], undefined, undefined, undefined, {
        now: () => reads++ * NODE_BEHIND_LIMIT_MS,
        sleep: () => (polls++ === 0 ? Promise.resolve() : new Promise<void>(() => undefined)),
      })
      await vi.waitFor(() => expect(alertOf(w, 'receipt-check-failed').exists()).toBe(true))
      expect(alertOf(w, 'receipt-check-failed').text()).toContain("still has not served batch 0's receipt data")
      expect(badge(w)).toBe('inconsistent')
      w.unmount()
    })

    it('marks only the tag unchecked for a finalized receipt held at submitted', async () => {
      const finalized = altered('getReceipt success', (r) => {
        r.tag = 'finalized'
      })
      const w = await run([finalized])
      expect(step(w)).toContain('Finalized')
      expect(alertOf(w, 'receipt-check-waiting').text()).toContain('as finalized')
      expect(badge(w)).toBe('pending')
      expect(w.text()).not.toContain('Gas used (unchecked)')
      expect(w.text()).not.toContain('Batch 0 (unchecked)')
      expect(w.text()).toContain('read at finalized (unchecked)')
      expect(w.text()).not.toContain('SUCCESS (unchecked)')
      w.unmount()
    })

    it('waits when Settlement lacks the batch', async () => {
      const w = await run([], settlementOf({}))
      expect(badge(w)).toBe('pending')
      expect(alertOf(w, 'receipt-check-waiting').text()).toContain('no batch 0 for domain 1')
      expect(step(w)).toContain('Executed')
      expect(w.text()).toContain('Gas used (unchecked)')
      expect(w.text()).toContain('Batch 0 (unchecked)')
      expect(w.text()).not.toContain('Domain (unchecked)')
      expect(w.text()).not.toContain('Sender (unchecked)')
      expect(w.find('a[href^="/address/"]').text()).toBe('Sender')
      w.unmount()
    })

    it('fails when the node send targets another domain', async () => {
      const w = await run([], undefined, async () => finalizeSend(2))
      expect(alertOf(w, 'receipt-check-failed').text()).toContain('calls domain 2')
      w.unmount()
    })

    it('fails when the node send is from another account', async () => {
      const address = Address.parse('z1qq6eg8n43g032hanpsfp02qcdmv7zfj3y2lt5d')
      const w = await run([], undefined, async () => ({ ...finalizeSend(1), address }))
      expect(alertOf(w, 'receipt-check-failed').text()).toContain(address.toString())
      expect(w.find('a[href^="/address/"]').text()).toBe('Sender (unchecked)')
      w.unmount()
    })

    it('waits when the node does not show the send', async () => {
      const w = await run([], undefined, async () => {
        throw new MissingSendError()
      })
      expect(alertOf(w, 'receipt-check-waiting').text()).toContain('does not show this send')
      expect(w.text()).toContain('Domain (unchecked)')
      expect(w.text()).toContain('Sender (unchecked)')
      w.unmount()
    })
  })
})
