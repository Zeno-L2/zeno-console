import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ref } from 'vue'
import { GatewayClient } from 'zeno-client'
import type { SettlementSource } from 'zeno-client'
import { WithdrawalReadService, OutboxProofError } from '@/core/withdrawal-read-service'
import type { WithdrawalReads } from '@/core/withdrawal-read-service'
import { answerOf, isFailedCheck, verificationState } from '@/core/verification'
import { useContractCall } from '@/core/composables/useContractCall'
import { ADDRESS, CONTRACT_ID, connectWallet, disconnectWallet, iface } from '@/core/composables/call-test-helpers'
import { StubProvider } from '@/core/stub-provider'
import { call, calls, outboxSettlement, recordedSends, replayClient, settlementFromGateway, wire } from '../replay-client'
import type { RecordedCall } from '../replay-client'
import { LIES, NOT_LIED } from './lying-gateway'

type Reply = Record<string, unknown>

/** The recorded answers of `method`, lied about when `lied` is set. */
function answersOf(method: string, lied: boolean): RecordedCall[] {
  return calls
    .filter((c) => c.method === method && c.response.result !== undefined)
    .map((c) => ({
      ...c,
      response: {
        result: lied
          ? LIES[method].apply(structuredClone(c.response.result) as Reply)
          : structuredClone(c.response.result),
      },
    }))
}

const clientOver = (method: string, lied: boolean, settlement: SettlementSource = settlementFromGateway()) =>
  new GatewayClient(replayClient(answersOf(method, lied)).client, { settlement, sends: recordedSends })

const reads: WithdrawalReads = {
  isOutboxProcessed: async () => false,
  getReleaseQueue: async () => ({ head: 0, tail: 0, list: [] }),
  getPauseState: async () => ({ global: null, domains: [] }) as never,
  getFrontierHeight: async () => 0,
  getBatch: async () => null,
}

const SEND = call('getReceipt success').params[0] as string
const CONTRACT = (call('read contract').params[2] as { contractId: string }).contractId
const PATH = (call('getProof').params[1] as string[])[0]
const OUTBOX_ID = call('outbox getOutboxProof 0').params[0] as string

/** Each checked row's read: it passes unchanged and fails when lied. */
const CHECKED: Record<string, (lied: boolean) => Promise<unknown>> = {
  zeno_read: async (lied) => {
    const contracts = await clientOver('zeno_read', lied).contracts(1)
    return answerOf(await contracts.contract(CONTRACT, 'latest')).check
  },
  zeno_getProof: async (lied) => answerOf(await clientOver('zeno_getProof', lied).getProof(1, [PATH] as never)).check,
  zeno_getReceipt: async (lied) => {
    const client = clientOver('zeno_getReceipt', lied)
    return client.verifyReceipt(SEND as never, (await client.getReceipt(SEND as never)).unverified)
  },
  zeno_getReceiptSidecar: async (lied) => {
    const client = clientOver('zeno_getReceiptSidecar', lied)
    return client.verifyReceipt(SEND as never, (await client.getReceipt(SEND as never)).unverified)
  },
  zeno_getReceiptProof: async (lied) => {
    const client = clientOver('zeno_getReceiptProof', lied)
    return client.verifyReceiptProof(SEND as never, (await client.getReceiptProof(SEND as never)).unverified)
  },
  zeno_getBatch: async (lied) => (await clientOver('zeno_getBatch', lied).getBatch(1)).check,
  zeno_getOutboxProof: async (lied) => {
    const client = clientOver('zeno_getOutboxProof', lied, outboxSettlement())
    const service = new WithdrawalReadService({ gateway: { client: async () => client } as never, reads })
    try {
      return await service.checkProof(OUTBOX_ID)
    } catch (error) {
      // The console's own rebuild of the proven message is a check too.
      if (error instanceof OutboxProofError) throw Object.assign(error, { failedCheck: true })
      throw error
    }
  },
}

/** Each gatewayWord row's read: an answer shown, never acted on. */
const WORD: Record<string, (lied: boolean) => Promise<Reply>> = {
  zeno_getOutbox: async (lied) =>
    (await clientOver('zeno_getOutbox', lied).getOutbox({ domainId: 1, toBatch: 0 } as never)) as unknown as Reply,
  zeno_getHead: async (lied) => (await clientOver('zeno_getHead', lied).getHead(1)) as unknown as Reply,
  zeno_getInputs: async (lied) =>
    (await clientOver('zeno_getInputs', lied).getInputs(
      call('getInputs by contract').params[0] as never
    )) as unknown as Reply,
  zeno_getEvents: async (lied) =>
    (await clientOver('zeno_getEvents', lied).getEvents({ domainId: 1 } as never)) as unknown as Reply,
  zeno_getStateAt: async (lied) =>
    (await clientOver('zeno_getStateAt', lied).getStateAt(1, PATH as never)) as unknown as Reply,
}

describe('the lies against the recorded answers', () => {
  it('has a row of each kind for every method the harness reads', () => {
    for (const [method, lie] of Object.entries(LIES)) {
      expect(['checked', 'gatewayWord'], method).toContain(lie.kind)
    }
    expect(Object.keys(LIES).sort()).toEqual(
      expect.arrayContaining([
        'zeno_read',
        'zeno_getReceipt',
        'zeno_getReceiptProof',
        'zeno_getBatch',
        'zeno_getOutboxProof',
        'zeno_getOutbox',
        'zeno_getHead',
        'zeno_chainInfo',
      ])
    )
  })

  describe.each(Object.entries(CHECKED))('%s, a checked answer', (method, read) => {
    it('passes the console\'s check unchanged', async () => {
      const outcome = await read(false)
      expect(outcome).toBeTruthy()
      if (typeof outcome === 'object' && outcome !== null && 'rootChecked' in outcome) {
        expect((outcome as { rootChecked: boolean }).rootChecked).toBe(true)
      }
      expect(LIES[method].kind).toBe('checked')
    })

    it('fails the console\'s check when the lie is applied', async () => {
      const error = await read(true).then(
        () => null,
        (e: unknown) => e
      )
      expect(error, 'the lie must be caught').not.toBeNull()
      expect(isFailedCheck(error) || (error as { failedCheck?: boolean }).failedCheck === true).toBe(true)
    })
  })

  describe.each(Object.entries(WORD))('%s, an answer the gateway alone vouches for', (method, read) => {
    it.each([false, true])('is the gateway\'s word, never a checked answer (lied: %s)', async (lied) => {
      const answer = await read(lied)
      expect('unverified' in answer).toBe(true)
      // The state the console derives from the answer's own check.
      const check = (answer as { check?: never }).check ?? null
      expect(check).toBeNull()
      expect(verificationState({ check })).toBe('gateway')
      expect(LIES[method].kind).toBe('gatewayWord')
    })

    it('changes the answer the console reads, and the gateway claims it verified', async () => {
      const honest = JSON.stringify(wire(await read(false)))
      const lied = JSON.stringify(wire(await read(true)))
      expect(lied).not.toBe(honest)
      if (method === 'zeno_getHead' || method === 'zeno_getOutbox') expect(lied).toContain('"verified":true')
    })
  })

  it('lists a withdrawal the gateway lied about with the lied amount as the gateway\'s word', async () => {
    const recorded = call('outbox getOutbox')
    const page = structuredClone(recorded.response.result) as { items: Reply[] }
    page.items = page.items.slice(0, 1).map((item) => ({
      ...item,
      kind: 'L1_WITHDRAWAL',
      recipient: 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp',
      assetId: '00'.repeat(22) + '14e66318c6318c6318c6',
      amount: '250000000',
      payload: '',
    }))
    const lied = { ...recorded, params: [{ domainId: 1, toBatch: 'latest' }], response: { result: LIES.zeno_getOutbox.apply(page as Reply) } }
    const client = new GatewayClient(replayClient([lied]).client, { settlement: outboxSettlement(), sends: recordedSends })
    const service = new WithdrawalReadService({ gateway: { client: async () => client } as never, reads })
    const { withdrawals } = await service.list(1)
    expect(withdrawals).toHaveLength(1)
    expect(withdrawals[0].item.amount).toBe('1')
    expect(withdrawals[0].item.verified).toBe(true)
    // The row's badge reads no check, whatever the gateway claims.
    expect(verificationState({ check: null })).toBe('gateway')
  })

  it('changes the lied fields and nothing the checks do not cover', () => {
    const honest = structuredClone(call('getOutbox empty').response.result) as Reply
    expect(LIES.zeno_getOutbox.apply(structuredClone(honest))).toMatchObject({ verified: true })
    const head = call('getHead').response.result as Reply
    const lied = LIES.zeno_getHead.apply(structuredClone(head)) as Reply
    expect(lied.domainId).toBe(head.domainId)
    expect((lied.pending as Reply).batchId).toBe((BigInt(String((head.pending as Reply).batchId)) + 100n).toString())
  })
})

describe('a receipt proof whose own receiptRoot field is lied about', () => {
  it('fails the proof check, and the console never shows the answer\'s own root', async () => {
    const recorded = call('getReceiptProof')
    const honest = recorded.response.result as Reply
    const lied = structuredClone(honest)
    lied.receiptRoot = String(lied.receiptRoot).slice(0, -1) + (String(lied.receiptRoot).endsWith('0') ? '1' : '0')
    const client = new GatewayClient(replayClient([{ ...recorded, response: { result: lied } }]).client, {
      settlement: settlementFromGateway(),
      sends: recordedSends,
    })
    const error = await client
      .verifyReceiptProof(SEND as never, (await client.getReceiptProof(SEND as never)).unverified)
      .then(() => null, (e: unknown) => e)
    expect(isFailedCheck(error)).toBe(true)
    // The tracker's receipt check never reads the answer's root; the
    // tracker tests in lies-console.test.ts pin that.
  })
})

describe('the chain info lie', () => {
  const featuresOf = async (lied: boolean) => (await clientOver('zeno_chainInfo', lied).contracts(1)).features

  it('negates every feature the console reads', async () => {
    const honest = await featuresOf(false)
    const lied = await featuresOf(true)
    for (const key of Object.keys(honest) as (keyof typeof honest)[]) expect(lied[key]).toBe(!honest[key])
  })

  it('leaves the call the console builds unchanged', async () => {
    const sendWith = async (lied: boolean) => {
      const stub = (await connectWallet(ADDRESS)) as StubProvider
      const c = useContractCall({
        domainId: ref(1),
        contractId: ref(CONTRACT_ID),
        iface: ref(iface),
        features: ref(await featuresOf(lied)),
        tag: ref('latest'),
      })
      c.selectMethod('add')
      c.argTexts.value = ['5']
      await c.send()
      expect(c.error.value).toBeNull()
      const block = stub.calls.find((x) => x.method === 'sendAccountBlock')?.args[0]
      await disconnectWallet()
      return block
    }
    const honest = await sendWith(false)
    expect(honest).toBeDefined()
    expect(await sendWith(true)).toEqual(honest)
  })
})

describe('every gateway method the client sends', () => {
  it('has a lie row or a stated reason for each, and none for a method the client does not send', () => {
    const dist = join(process.cwd(), 'node_modules/zeno-client/dist')
    const files = (readdirSync(dist, { recursive: true }) as string[]).filter((file) => file.endsWith('.js'))
    const names = new Set<string>()
    for (const file of files) {
      for (const match of readFileSync(join(dist, file), 'utf8').matchAll(/["']zeno_[A-Za-z]+["']/g)) {
        names.add(match[0].slice(1, -1))
      }
    }
    expect(names.size).toBeGreaterThan(0)
    expect([...names].filter((name) => !(name in LIES) && !(name in NOT_LIED))).toEqual([])
    expect(Object.keys(NOT_LIED).filter((name) => name in LIES)).toEqual([])
    expect([...Object.keys(LIES), ...Object.keys(NOT_LIED)].filter((name) => !names.has(name))).toEqual([])
    for (const [method, reason] of Object.entries(NOT_LIED)) expect(reason.length, method).toBeGreaterThan(20)
  })
})
