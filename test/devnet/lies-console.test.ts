import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { sha3_256 } from '@noble/hashes/sha3'
import { Hash, Zenon, settlement as settlementLib } from 'znn-typescript-sdk'
import type { AccountBlockTemplate } from 'znn-typescript-sdk'
import { GatewayClient, decodeOutboxMessage } from 'zeno-client'
import type { SettlementBatchEntry, SettlementSource } from 'zeno-client'
import { GatewayService } from '@/core/gateway-service'
import { ContractRegistryService } from '@/core/contract-registry-service'
import { SettlementService } from '@/core/settlement-service'
import { TxTrackerService } from '@/core/tx-tracker-service'
import { SettlementWriteService } from '@/core/settlement-write-service'
import { WithdrawalService } from '@/core/withdrawal-service'
import { useContractCall } from '@/core/composables/useContractCall'
import { connectWallet, disconnectWallet, iface } from '@/core/composables/call-test-helpers'
import type { RecordedCall } from '../replay-client'
import { useBatch } from '@/core/composables/useBatch'
import { useContract } from '@/core/composables/useContract'
import { isFailedCheck, verificationState } from '@/core/verification'
import { call, entryOf, recordedSends, replayClient, result, settlementOf, wire } from '../replay-client'
import { fakeZenonService, fixture } from '../rpc-fixture'
import { LIES } from './lying-gateway'

/** A recorded call with the lie of its method applied. */
const lied = (name: string, extra: Partial<RecordedCall> = {}): RecordedCall => {
  const source = call(name)
  return {
    ...source,
    ...extra,
    response: { result: LIES[source.method].apply(structuredClone(source.response.result) as Record<string, unknown>) },
  }
}

const batch3 = () => entryOf(result('getBatch latest'))

/** The console's composables over the real client and recording. */
function serve(extra: RecordedCall[], settlement: SettlementSource) {
  const service = new GatewayService({ getBatch: async () => null } as never)
  const { client } = replayClient(extra)
  vi.spyOn(service, 'client').mockResolvedValue(new GatewayClient(client, { settlement, sends: recordedSends }))
  vi.spyOn(GatewayService, 'getInstance').mockReturnValue(service)
  vi.spyOn(ContractRegistryService, 'getInstance').mockReturnValue({ get: async () => null } as never)
  const { service: zenon } = fakeZenonService(1000, { 'embedded.settlement.getBatch': { ...fixture.batch, domainId: 1, batchId: 3 } })
  vi.spyOn(SettlementService, 'getInstance').mockReturnValue(new SettlementService(zenon))
  return service
}

describe('the lies through the console\'s composables', () => {
  afterEach(() => vi.restoreAllMocks())

  describe('a lie on the contract read', () => {
    const contractId = (call('read contract').params as [number, string, { contractId: string }])[2].contractId
    const settlement = () => settlementOf({ 3: batch3() }, { nextBatchId: 4 })
    const open = () => useContract(contractId, { domainId: 1, domainStatus: ref(null) })

    it('leaves the honest view checked', async () => {
      serve([], settlement())
      const c = open()
      await c.load()
      expect(c.failedCheck.value).toBe(false)
      expect(c.view.value?.check.rootChecked).toBe(true)
      expect(c.viewCheck.value).not.toBeNull()
    })

    it('ends in a failed check with no checked view and no checked code hash', async () => {
      serve([lied('read contract', { params: [...call('read contract').params, 'latest'] })], settlement())
      const c = open()
      await c.load()
      expect(c.failedCheck.value).toBe(true)
      expect(c.viewCheck.value).toBeNull()
      expect(c.checkedCodeHash.value).toBeNull()
      expect(verificationState({ check: c.viewCheck.value, failed: c.failedCheck.value })).toBe('inconsistent')
    })
  })

  describe('a lie on the batch read', () => {
    const batch = (extra: RecordedCall[]) => {
      serve(extra, settlementOf({ 3: batch3() }, { nextBatchId: 4 }))
      return useBatch(ref(1), ref(3n))
    }

    it('ends in a failed check', async () => {
      const source = call('getBatch latest')
      const b = batch([lied('getBatch latest', { params: [1, '3'] })])
      await b.load()
      expect(source.method).toBe('zeno_getBatch')
      expect(b.failedCheck.value).toBe(true)
      expect(b.l2.value?.check.rootChecked ?? false).toBe(false)
    })

    it('leaves the honest batch checked', async () => {
      const b = batch([{ ...call('getBatch latest'), params: [1, '3'] }])
      await b.load()
      expect(b.failedCheck.value).toBe(false)
      expect(b.l2.value?.check.rootChecked).toBe(true)
    })
  })

  describe('a lie on the receipt reads, through the tracker service the tracker composable wires', () => {
    const SEND = result<{ sendHash: string }>('getReceipt success').sendHash

    /** A tracker over the lied recording, Settlement holding it. */
    function tracker(extra: RecordedCall[]) {
      const entry: SettlementBatchEntry = entryOf(result('getBatch by id'))
      const settlement: SettlementSource = {
        ...settlementOf({}),
        batch: async () => entry,
        nextBatchId: async () => 1n,
      }
      const { client } = replayClient(extra)
      const gateway = new GatewayClient(client, { settlement, sends: recordedSends })
      const tracked = new TxTrackerService({
        ledger: { getSend: async () => ({ received: true, createsInput: true }) },
        gateway: { client: async () => gateway },
        sleep: async () => undefined,
        pollIntervalMs: 1,
        now: () => 0,
      })
      return tracked
    }

    it('verifies the honest receipt', async () => {
      expect((await tracker([]).snapshot(SEND)).proof?.state).toBe('verified')
    })

    it('stays verified, and shows nothing of the answer\'s own root, when only that root is lied about', async () => {
      const proof = call('getReceiptProof')
      const honest = proof.response.result as { receiptRoot: string }
      const lie = String(honest.receiptRoot).slice(0, -1) + (String(honest.receiptRoot).endsWith('0') ? '1' : '0')
      const state = await tracker([{ ...proof, response: { result: { ...honest, receiptRoot: lie } } }]).snapshot(SEND)
      expect(state.proof?.state).toBe('verified')
      expect(JSON.stringify(wire(state))).not.toContain(lie)
    })

    it.each(['getReceipt success', 'getReceiptProof', 'getReceiptSidecar'])('never reaches Verified under the lie on %s', async (name) => {
      const state = await tracker([lied(name)]).snapshot(SEND)
      expect(state.proof?.state).toBe('failed')
    })
  })

  describe('a lie on the outbox proof, through the relay', () => {
    // The recording holds no withdrawal, so the transport serves a
    // two-message batch of withdrawals built here: leaf = H(0x00 ||
    // message), root = H(0x01 || leaf0 || leaf1), and message 0's
    // proof is its right sibling.
    const sha = (...parts: Uint8Array[]) => sha3_256(Uint8Array.from(parts.flatMap((p) => [...p])))
    const u32 = (n: number) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255)
    const u64 = (n: number) => Uint8Array.from([...u32(0), ...u32(n)])
    const recipient = new Uint8Array(20).fill(7)
    recipient[0] = 0
    const amount = new Uint8Array(32)
    amount[31] = 9
    /** A 133-byte kind 1 withdrawal of 9 ZNN from `inputIndex`. */
    const withdrawal = (inputIndex: number) => Uint8Array.from([
      ...new Uint8Array(32).fill(0xc0), ...u64(inputIndex), ...u32(0), 1, ...recipient,
      ...Buffer.from('00'.repeat(22) + '14e66318c6318c6318c6', 'hex'), ...amount, ...u32(0),
    ])
    const BATCH = 5n
    const m0 = withdrawal(1)
    const leaf1 = sha(Uint8Array.of(0), withdrawal(2))
    const root = sha(Uint8Array.of(1), sha(Uint8Array.of(0), m0), leaf1)
    const OUTBOX_ID = settlementLib.outboxId(1, BATCH, 1n, 0).toString()
    const SIGNER = 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp'
    const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
    const entry: SettlementBatchEntry = {
      preStateRoot: Hash.parse('00'.repeat(32)),
      postStateRoot: Hash.parse('00'.repeat(32)),
      receiptRoot: Hash.parse('00'.repeat(32)),
      outboxRoot: Hash.parse(hex(root)),
      daHash: Hash.parse('00'.repeat(32)),
      finalizeAtHeight: 0n,
    }

    /** The gateway's honest proof answer for message 0. */
    const honestAnswer = (): Record<string, unknown> => {
      const msg = decodeOutboxMessage(m0)
      return {
        domainId: 1,
        batchId: BATCH.toString(),
        verified: true,
        tag: 'finalized',
        outboxId: OUTBOX_ID,
        outboxRoot: hex(root),
        message: hex(m0),
        inclusionProof: hex(Uint8Array.from([...u32(1), 1, ...leaf1])),
        decoded: {
          outboxId: OUTBOX_ID,
          sourceContract: hex(msg.sourceContract.getBytes()),
          inputIndex: msg.inputIndex.toString(),
          outboxIndex: msg.outboxIndex,
          kind: 'L1_WITHDRAWAL',
          targetContract: null,
          recipient: (msg as { recipient: { toString(): string } }).recipient.toString(),
          assetId: hex((msg as { assetId: Hash }).assetId.getBytes()),
          amount: (msg as { amount: bigint }).amount.toString(),
          payload: hex(msg.payload),
        },
        processedOutbox: false,
      }
    }

    /** The relay over a transport answering the proof with `answer`. */
    function relayOver(answer: Record<string, unknown>) {
      Zenon.setChainID(1)
      const settlement = settlementOf({ [Number(BATCH)]: entry }, { nextBatchId: Number(BATCH) + 1 })
      const transport = {
        async sendRequest(method: string) {
          if (method === 'zeno_getOutboxProof') return answer
          throw { code: -32601, message: `unexpected ${method}` }
        },
      }
      const gateway = new GatewayClient(transport as never, { settlement, sends: recordedSends })
      const sent: AccountBlockTemplate[] = []
      const service = new WithdrawalService({
        gateway: { client: async () => gateway },
        reads: {
          isOutboxProcessed: async () => false,
          getReleaseQueue: async () => ({ list: [] }),
          getPauseState: async () => ({ global: null, domains: [] }) as never,
          getFrontierHeight: async () => 0,
          getBatch: async () => ({ outboxRoot: entry.outboxRoot, finalizeAtHeight: 0 }) as never,
        },
        writer: new SettlementWriteService({ getZenon: () => Zenon.getInstance(), ensureInitialized: async () => undefined }),
        ledger: { getSend: async () => null },
        wallet: { send: async (template) => (sent.push(template), { hash: 'cd'.repeat(32) }) },
      })
      return { service, sent }
    }

    it('relays the honest proof with one send', async () => {
      const { service, sent } = relayOver(honestAnswer())
      expect(await service.relay(1, OUTBOX_ID, SIGNER)).toBe('cd'.repeat(32))
      expect(sent).toHaveLength(1)
    })

    it('refuses the relay with a failed check and no send under the lie', async () => {
      const { service, sent } = relayOver(LIES.zeno_getOutboxProof.apply(honestAnswer()) as Record<string, unknown>)
      const error = await service.relay(1, OUTBOX_ID, SIGNER).catch((e: unknown) => e)
      expect(isFailedCheck(error), String(error)).toBe(true)
      expect(sent).toHaveLength(0)
    })
  })

  describe('a lie on the contract read at latest, through a call encoded at Finalized', () => {
    const contractId = (call('read contract').params as [number, string, { contractId: string }])[2].contractId
    const sourceCodeHash = (result('read contract') as { result: { sourceCodeHash: string } }).result.sourceCodeHash
    const OTHER_CODE = 'other code at the latest tag'
    const NOT_CHECKED = 'could not check the code'
    const settlement = () => settlementOf({ 3: batch3() }, { nextBatchId: 4 })
    const features = { upgrade: true, ownershipTransfer: true, storageQuota: true, payableCalls: true, deposits: true, nativeAddresses: false }
    const sends = (stub: { calls: { method: string }[] }) => stub.calls.filter((x) => x.method === 'sendAccountBlock').length

    /**
     * A call at Finalized whose interface is for the recorded
     * contract's code.
     */
    const callAtFinalized = () => {
      const c = useContractCall({
        domainId: ref(1),
        contractId: ref(contractId),
        iface: ref({ ...iface, code_hash: sourceCodeHash }),
        features: ref(features),
        tag: ref('finalized'),
      })
      c.selectMethod('add')
      c.argTexts.value = ['5']
      return c
    }

    afterEach(async () => {
      await disconnectWallet()
    })

    it('sends when the honest read shows the same code', async () => {
      const stub = await connectWallet()
      serve([], settlement())
      const c = callAtFinalized()
      await c.send()
      expect(c.error.value).toBeNull()
      expect(sends(stub)).toBe(1)
    })

    it('sends nothing under the lie, with the failed check as its error', async () => {
      const stub = await connectWallet()
      serve([lied('read contract', { params: [...call('read contract').params, 'latest'] })], settlement())
      const c = callAtFinalized()
      await c.send()
      expect(c.error.value).not.toBeNull()
      expect(c.error.value).not.toContain(OTHER_CODE)
      expect(c.error.value).not.toContain(NOT_CHECKED)
      expect(sends(stub)).toBe(0)
    })
  })
})
