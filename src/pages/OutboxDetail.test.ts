import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import type { SettlementBatchEntry, SettlementSource } from 'zeno-client'
import { Hash, settlement } from 'znn-typescript-sdk'
import { WithdrawalReadService } from '@/core'
import type { WithdrawalReads } from '@/core'
import { useDomainHeads } from '@/core'
import { altered, outboxSettlement, result, settlementOf } from '../../test/replay-client'
import type { RecordedCall } from '../../test/replay-client'
import {
  BURN_BATCH,
  BURN_OUTBOX_ROOT,
  BURN_PROOF,
  burnAnswer,
  burnEntry,
  burnMessage,
  burnOutboxId,
} from '../../test/burn'
import { advanceHead } from '../../test/lists'
import { gatewayService, mountAt, useRecordedGateway } from '../../test/helpers'
import OutboxDetail from './OutboxDetail.vue'

// It reads the user's node. finality-wait.test.ts covers it.
vi.mock('@/components/BatchFinalAt.vue', () => ({ default: { render: () => null } }))

const routes = [{ path: '/outbox/:outboxId', component: OutboxDetail }]
const proof0 = result<Record<string, any>>('outbox getOutboxProof 0') // eslint-disable-line @typescript-eslint/no-explicit-any
const OUTBOX_ID = proof0.outboxId as string

const ZERO = Hash.parse('00'.repeat(32))
/** A Settlement entry holding `outboxRoot`, with zero for the rest. */
const entryWith = (outboxRoot: string): SettlementBatchEntry => ({
  preStateRoot: ZERO,
  postStateRoot: ZERO,
  receiptRoot: ZERO,
  outboxRoot: Hash.parse(outboxRoot),
  daHash: ZERO,
  finalizeAtHeight: 2n ** 64n - 1n,
})

/**
 * go-zenon's TestDumpSettlementSdkWithdrawalFixture recording, "leaf
 * 2": a withdrawal message, its inclusion proof and the root of its
 * batch. The Settlement side of the two go-zenon cases uses these
 * roots, not a gateway answer.
 */
const GO_LEAF_2 = {
  message:
    '406cd7a6a77afa6230ecfa7cbcdd251a7c2777f1b7144f94e33f42297f94cdb10000000000000002000000020100000000000000000000000000000000000000000000000000000000000000000000000000000000000014e66318c6318c6318c6000000000000000000000000000000000000000000000000000000000000000300000000',
  proof:
    '0000000301b97eb0ec89320f9de989a090df0e090b18fd468e36714182ff9695a9185da925003dddcb1f72c63b1f9336aa2f9a84175f0454919ce9f2a162e3cd129e1eaabb37012810c3c5c2f9c0759b4ac35dab25f97c0b07504362d91b070a83a1c6b06977f2',
  root: '4fade5f2c02687c26180e39f9835addadeddefb95d1d2875ea8701b5d5a26d7d',
}
/** go-zenon's "single message" root, which leaf 2 does not fold to. */
const GO_SINGLE_ROOT = '001c168679895065f2f820e45fa85506caf4be289cce8f661bb03e6da9198604'
const GO_LEAF_2_ID = settlement.outboxId(1, 0n, 2n, 2).toString()

/** The gateway's answer for leaf 2, with `decoded` written by hand. */
const goLeaf2Reply: RecordedCall = {
  name: 'go-zenon leaf 2',
  method: 'zeno_getOutboxProof',
  params: [GO_LEAF_2_ID],
  response: {
    result: {
      domainId: 1,
      batchId: '0',
      outboxId: GO_LEAF_2_ID,
      outboxRoot: GO_LEAF_2.root,
      message: GO_LEAF_2.message,
      inclusionProof: GO_LEAF_2.proof,
      decoded: {
        outboxId: GO_LEAF_2_ID,
        sourceContract: '406cd7a6a77afa6230ecfa7cbcdd251a7c2777f1b7144f94e33f42297f94cdb1',
        inputIndex: '2',
        outboxIndex: 2,
        kind: 'L1_WITHDRAWAL',
        targetContract: null,
        recipient: 'z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f',
        assetId: '0000000000000000000000000000000000000000000014e66318c6318c6318c6',
        amount: '3',
        payload: '',
      },
      processedOutbox: false,
    },
  },
}

function serve(extra: RecordedCall[] = [], source: SettlementSource = outboxSettlement()) {
  useRecordedGateway(extra, source)
  const reads: WithdrawalReads = {
    isOutboxProcessed: async () => false,
    getReleaseQueue: async () => ({ list: [] }),
    getPauseState: async () => ({ global: null, domains: [] }) as never,
    getFrontierHeight: async () => 0,
    getBatch: async () => null,
  }
  vi.spyOn(WithdrawalReadService, 'getInstance').mockReturnValue(new WithdrawalReadService({ gateway: gatewayService, reads }))
}

async function render(id = OUTBOX_ID) {
  const { wrapper } = await mountAt(`/outbox/${id}`, routes)
  await vi.waitFor(() =>
    expect(wrapper.find('[data-slot="proof-match"], [data-slot="proof-pending"], [data-slot="proof-error"], [role="alert"]').exists()).toBe(true)
  )
  await flushPromises()
  return wrapper
}

const badge = (w: Awaited<ReturnType<typeof render>>) => w.find('[data-slot="verification-badge"]')

describe('OutboxDetail', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ''
    useDomainHeads().heads.value = {}
  })

  it('shows a withdrawal of a batch Settlement has not finalized as waiting for finality (Settlement root from go-zenon)', async () => {
    serve([goLeaf2Reply], settlementOf({ 0: entryWith(GO_LEAF_2.root) }, { nextBatchId: 1 }))
    const w = await render(GO_LEAF_2_ID)
    expect(badge(w).attributes('data-state')).toBe('verified')
    expect(w.find('[data-slot="withdrawal-state"]').text()).toBe('Waiting for finality')
    w.unmount()
  })

  it('shows a verified go-zenon withdrawal with its proven message and Ready to relay once its batch is final (Settlement root from go-zenon)', async () => {
    serve([goLeaf2Reply], settlementOf({ 0: { ...entryWith(GO_LEAF_2.root), finalizeAtHeight: 0n } }, { nextBatchId: 1 }))
    const w = await render(GO_LEAF_2_ID)
    expect(badge(w).attributes('data-state')).toBe('verified')
    expect(w.find('[data-slot="proof-match"]').text()).toContain(
      'matches the outbox root Settlement recorded for batch 0, and the message is the requested outbox message'
    )
    expect(w.text()).toContain('z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f')
    expect(w.text()).toContain('0.00000003')
    expect(w.find('[data-slot="withdrawal-state"]').text()).toBe('Ready to relay')
    w.unmount()
  })

  it('fails the check, with no match note and no message, when Settlement holds another root (Settlement root from go-zenon)', async () => {
    serve([goLeaf2Reply], settlementOf({ 0: entryWith(GO_SINGLE_ROOT) }, { nextBatchId: 1 }))
    const w = await render(GO_LEAF_2_ID)
    expect(badge(w).attributes('data-state')).toBe('inconsistent')
    expect(w.find('[data-slot="proof-error"]').exists()).toBe(true)
    expect(w.find('[data-slot="proof-match"]').exists()).toBe(false)
    expect(w.text()).not.toContain('z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f')
    w.unmount()
  })

  it('shows Inconsistent for a proof with a flipped byte', async () => {
    const tampered = altered('outbox getOutboxProof 0', (r) => {
      r.inclusionProof = (r.inclusionProof as string).replace(/.$/, (c: string) => (c === '0' ? '1' : '0'))
    })
    serve([tampered])
    const w = await render()
    expect(w.find('[data-slot="proof-error"]').exists()).toBe(true)
    expect(badge(w).attributes('data-state')).toBe('inconsistent')
    expect(w.find('[data-slot="proof-match"]').exists()).toBe(false)
    expect(w.find('[data-slot="proof-pending"]').exists()).toBe(false)
    w.unmount()
  })

  it('shows Inconsistent and no message for a forged decoded field, through the real client', async () => {
    const forged = altered('outbox getOutboxProof 0', (r) => {
      r.decoded.payload = 'ff'
    })
    serve([forged])
    const w = await render()
    expect(badge(w).attributes('data-state')).toBe('inconsistent')
    expect(w.find('[data-slot="proof-match"]').exists()).toBe(false)
    expect(w.text()).not.toContain('L2_DELIVERY')
    w.unmount()
  })

  it('shows the recorded L2 delivery as Verified (Settlement built from the gateway answer)', async () => {
    serve()
    const w = await render()
    expect(badge(w).attributes('data-state')).toBe('verified')
    expect(w.text()).toContain('L2_DELIVERY')
    expect(w.find('a[href="/batches/1/0"]').exists()).toBe(true)
    expect(w.find('[data-slot="withdrawal-state"]').exists()).toBe(false)
    w.unmount()
  })

  it('shows Pending with a note and no message when Settlement holds no batch', async () => {
    serve([], settlementOf({}))
    const w = await render()
    expect(w.find('[data-slot="proof-pending"]').text()).toContain(
      "Settlement on your node does not hold this message's batch yet, so the console has not checked it"
    )
    expect(badge(w).attributes('data-state')).toBe('pending')
    expect(w.find('[data-slot="proof-error"]').exists()).toBe(false)
    expect(w.find('[data-slot="proof-match"]').exists()).toBe(false)
    expect(w.text()).not.toContain('Source contract')
    expect(w.find('[data-slot="rpc-json"]').exists()).toBe(true)
    w.unmount()
  })

  it('shows a root-checked burn as Verified with kind, asset and amount and no recipient or state (built from CV-CUSTODY-7)', async () => {
    expect(settlement.outboxProofRoot(burnMessage, Buffer.from(BURN_PROOF, 'hex')).toString()).toBe(BURN_OUTBOX_ROOT)
    serve([burnAnswer()], settlementOf({ [BURN_BATCH]: burnEntry() }, { nextBatchId: BURN_BATCH + 1 }))
    const w = await render(burnOutboxId)
    expect(badge(w).attributes('data-state')).toBe('verified')
    expect(w.text()).toContain('L1_BURN')
    expect(w.text()).toContain('300')
    expect(w.text()).not.toContain('Recipient')
    expect(w.find('[data-slot="withdrawal-state"]').exists()).toBe(false)
    w.unmount()
  })

  it('shows an unchecked burn as Pending with no message, even with a self-consistent forged amount (built from CV-CUSTODY-7)', async () => {
    const forged = burnAnswer((r) => {
      r.message = r.message.replace('012c00000000', '012d00000000')
      r.decoded.amount = '301'
      // The forger names the root its own message folds to.
      r.outboxRoot = settlement.outboxProofRoot(Buffer.from(r.message, 'hex'), Buffer.from(BURN_PROOF, 'hex')).toString()
    })
    serve([forged], settlementOf({}, { nextBatchId: BURN_BATCH }))
    const w = await render(burnOutboxId)
    expect(badge(w).attributes('data-state')).toBe('pending')
    expect(w.find('[data-slot="proof-pending"]').exists()).toBe(true)
    expect(w.find('[data-slot="proof-match"]').exists()).toBe(false)
    expect(w.text()).not.toContain('Source contract')
    expect(w.text()).not.toContain('Kind')
    expect(w.text()).not.toContain('Amount')
    expect(w.find('[data-slot="withdrawal-state"]').exists()).toBe(false)
    w.unmount()
  })

  it('shows an unchecked burn as Pending with no message (built from CV-CUSTODY-7)', async () => {
    serve([burnAnswer()], settlementOf({}, { nextBatchId: BURN_BATCH }))
    const w = await render(burnOutboxId)
    expect(badge(w).attributes('data-state')).toBe('pending')
    expect(w.find('[data-slot="proof-pending"]').exists()).toBe(true)
    expect(w.text()).not.toContain('Source contract')
    w.unmount()
  })

  it('fails a burn whose proven bytes carry another amount than the root covers (built from CV-CUSTODY-7)', async () => {
    const forged = burnAnswer((r) => {
      r.message = r.message.replace('012c00000000', '012d00000000')
      r.decoded.amount = '301'
    })
    serve([forged], settlementOf({ [BURN_BATCH]: burnEntry() }, { nextBatchId: BURN_BATCH + 1 }))
    const w = await render(burnOutboxId)
    expect(badge(w).attributes('data-state')).toBe('inconsistent')
    expect(w.find('[data-slot="proof-match"]').exists()).toBe(false)
    expect(w.text()).not.toContain('L1_BURN')
    w.unmount()
  })

  it('fails a burn when Settlement records another outbox root for its batch (built from CV-CUSTODY-7)', async () => {
    serve([burnAnswer()], settlementOf({ [BURN_BATCH]: burnEntry({ outboxRoot: ZERO }) }, { nextBatchId: BURN_BATCH + 1 }))
    const w = await render(burnOutboxId)
    expect(badge(w).attributes('data-state')).toBe('inconsistent')
    expect(w.find('[data-slot="proof-match"]').exists()).toBe(false)
    expect(w.text()).not.toContain('L1_BURN')
    w.unmount()
  })

  it('never shows a withdrawal with a forged decoded amount as Verified, with or without a checked root', async () => {
    const forged = structuredClone(goLeaf2Reply) as { response: { result: { decoded: { amount: string } } } }
    forged.response.result.decoded.amount = '777000000'
    for (const held of [settlementOf({}), settlementOf({ 0: entryWith(GO_LEAF_2.root) }, { nextBatchId: 1 })]) {
      serve([forged as unknown as RecordedCall], held)
      const w = await render(GO_LEAF_2_ID)
      expect(badge(w).attributes('data-state')).toBe('inconsistent')
      expect(w.find('[data-slot="proof-match"]').exists()).toBe(false)
      expect(w.find('[data-slot="withdrawal-state"]').exists()).toBe(false)
      expect(w.text()).not.toContain('Amount')
      w.unmount()
      vi.restoreAllMocks()
    }
  })

  it('shows the state of the latest read when an earlier read resolves later', async () => {
    serve([goLeaf2Reply], settlementOf({ 0: entryWith(GO_LEAF_2.root) }, { nextBatchId: 1 }))
    let releaseFirst: (state: 'queued') => void = () => undefined
    const spy = vi
      .spyOn(WithdrawalReadService.prototype, 'withdrawalState')
      .mockImplementationOnce(() => new Promise((resolve) => (releaseFirst = resolve)))
      .mockResolvedValue('released')
    const { wrapper: w } = await mountAt(`/outbox/${GO_LEAF_2_ID}`, routes)
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(useDomainHeads().heads.value[1]).toBeDefined())
    advanceHead(9n)
    await vi.waitFor(() => expect(w.find('[data-slot="withdrawal-state"]').text()).toBe('Released'))
    releaseFirst('queued')
    await flushPromises()
    expect(w.find('[data-slot="withdrawal-state"]').text()).toBe('Released')
    w.unmount()
  })

  it('shows the state of the outbox id of the route when an earlier id resolves later', async () => {
    serve([goLeaf2Reply], settlementOf({ 0: entryWith(GO_LEAF_2.root) }, { nextBatchId: 1 }))
    const check = WithdrawalReadService.prototype.checkProof
    vi.spyOn(WithdrawalReadService.prototype, 'checkProof').mockImplementation(function (this: WithdrawalReadService) {
      return check.call(this, GO_LEAF_2_ID)
    })
    let releaseFirst: (state: 'queued') => void = () => undefined
    const spy = vi
      .spyOn(WithdrawalReadService.prototype, 'withdrawalState')
      .mockImplementationOnce(() => new Promise((resolve) => (releaseFirst = resolve)))
      .mockResolvedValue('released')
    const { wrapper: w, router } = await mountAt(`/outbox/${GO_LEAF_2_ID}`, routes)
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1))
    await router.push(`/outbox/${'cd'.repeat(32)}`)
    await vi.waitFor(() => expect(w.find('[data-slot="withdrawal-state"]').text()).toBe('Released'))
    releaseFirst('queued')
    await flushPromises()
    expect(w.find('[data-slot="withdrawal-state"]').text()).toBe('Released')
    w.unmount()
  })

  it('shows the proof of the outbox id of the route when an earlier id is checked later', async () => {
    serve([goLeaf2Reply], settlementOf({ 0: entryWith(GO_LEAF_2.root) }, { nextBatchId: 1 }))
    const check = WithdrawalReadService.prototype.checkProof
    const service = WithdrawalReadService.getInstance()
    const earlier = await check.call(service, GO_LEAF_2_ID)
    if (!earlier.checked) throw new Error('expected a checked proof')
    let releaseFirst: (value: typeof earlier) => void = () => undefined
    vi.spyOn(WithdrawalReadService.prototype, 'checkProof')
      .mockImplementationOnce(() => new Promise((resolve) => (releaseFirst = resolve)))
      .mockImplementation(function (this: WithdrawalReadService) {
        return check.call(this, GO_LEAF_2_ID)
      })
    vi.spyOn(WithdrawalReadService.prototype, 'withdrawalState').mockResolvedValue('released')
    const { wrapper: w, router } = await mountAt(`/outbox/${'ab'.repeat(32)}`, routes)
    await router.push(`/outbox/${'cd'.repeat(32)}`)
    await vi.waitFor(() => expect(w.find('[data-slot="proof-match"]').text()).toContain('batch 0'))
    releaseFirst({ ...earlier, proof: { ...earlier.proof, batchId: 77n } })
    await flushPromises()
    expect(w.find('[data-slot="proof-match"]').text()).toContain('batch 0')
    expect(w.find('[data-slot="proof-match"]').text()).not.toContain('batch 77')
    w.unmount()
  })

  it('drops a stale pending note when a reload fails the proof check', async () => {
    serve([], settlementOf({}))
    const w = await render()
    expect(w.find('[data-slot="proof-pending"]').exists()).toBe(true)
    await vi.waitFor(() => expect(useDomainHeads().heads.value[1]).toBeDefined())
    serve([altered('outbox getOutboxProof 0', (r) => { r.outboxRoot = '11'.repeat(32) })])
    advanceHead(9n)
    await vi.waitFor(() => expect(w.find('[data-slot="proof-error"]').exists()).toBe(true))
    expect(w.find('[data-slot="proof-pending"]').exists()).toBe(false)
    expect(w.find('[data-slot="proof-match"]').exists()).toBe(false)
    w.unmount()
  })

  it('drops a stale match note when a reload fails the proof check', async () => {
    serve()
    const w = await render()
    expect(w.find('[data-slot="proof-match"]').exists()).toBe(true)
    await vi.waitFor(() => expect(useDomainHeads().heads.value[1]).toBeDefined())
    serve([altered('outbox getOutboxProof 0', (r) => { r.outboxRoot = '11'.repeat(32) })])
    advanceHead(9n)
    await vi.waitFor(() => expect(w.find('[data-slot="proof-error"]').exists()).toBe(true))
    expect(w.find('[data-slot="proof-match"]').exists()).toBe(false)
    w.unmount()
  })

  it('shows the inconsistent banner and badge when the domain head is INCONSISTENT', async () => {
    serve([altered('getHead', (r) => { r.status = 'INCONSISTENT' })])
    const w = await render()
    await vi.waitFor(() => expect(w.find('[data-slot="inconsistent-banner"]').exists()).toBe(true))
    expect(badge(w).attributes('data-state')).toBe('inconsistent')
    w.unmount()
  })

  it('says no outbox message has the id when the gateway does not know it', async () => {
    serve()
    const w = await render('0'.repeat(64))
    expect(w.text()).toContain('No outbox message has this id')
    expect(w.find('[data-slot="proof-match"]').exists()).toBe(false)
    w.unmount()
  })

  it('rejects an id that is not 64 hex characters and reads nothing', async () => {
    serve()
    const checkProof = vi.spyOn(WithdrawalReadService.getInstance(), 'checkProof')
    const { wrapper } = await mountAt('/outbox/xyz', routes)
    await flushPromises()
    expect(wrapper.text()).toContain('Not an outbox id')
    expect(checkProof).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('keeps the recorded call behind the page in the playground link', async () => {
    serve()
    const w = await render()
    const href = w.find('[data-slot="rpc-json"] a').attributes('href') ?? ''
    expect(href).toContain('method=zeno_getOutboxProof')
    expect(decodeURIComponent(href)).toContain(OUTBOX_ID)
    w.unmount()
  })
})
