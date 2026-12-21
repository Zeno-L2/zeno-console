import { describe, expect, it } from 'vitest'
import { GatewayClient, ZenoWriter } from 'zeno-client'
import { Hash, settlement } from 'znn-typescript-sdk'
import { BatchRefusedError } from './settlement-service'
import { OutboxProofError, WithdrawalReadService } from './withdrawal-read-service'
import type { CheckedOutbox } from './withdrawal-read-service'
import { BURN_ASSET, BURN_SOURCE, burnEntry } from '../../test/burn'
import { decoded, replayClient, result, settlementOf } from '../../test/replay-client'

const ZNN_ASSET = '00'.repeat(22) + '14e66318c6318c6318c6'

interface Rig {
  service: WithdrawalReadService
  state: {
    items: Record<string, unknown>[]
    pages: number
    filters: Record<string, unknown>[]
    processed: Set<string>
    queue: string[]
    /** Position of the queue's first entry. */
    queueHead: number
    /** Runs before each queue read, given how many came before it. */
    beforeQueueRead: (reads: number) => void
    pause: {
      global: { relayPaused: boolean; relayEndHeight: number } | null
      domains: { domainId: number; relayPaused: boolean; relayEndHeight: number }[]
    }
    frontier: number
    frontierFails: boolean
    proof: Record<string, unknown>
    batchRoot: string | null
    /** The held batch's finalizeAtHeight. */
    finalizeAt: number
    frontierReads: number
    queueReads: number
    processedReads: number
    batchReads: number
  }
}

/** The recorded proof as the client answers it after a root match. */
const rootChecked = (proof: Record<string, unknown>) => ({
  ...proof,
  finalized: false,
  processedOutbox: false,
  check: { rootChecked: true },
})

function rig(): Rig {
  const state: Rig['state'] = {
    items: [],
    pages: 1,
    filters: [],
    processed: new Set(),
    queue: [],
    queueHead: 0,
    beforeQueueRead: () => {},
    pause: { global: null, domains: [] },
    frontier: 100,
    frontierFails: false,
    proof: rootChecked(decoded(result('outbox getOutboxProof 0'))),
    batchRoot: result<{ outboxRoot: string }>('outbox getOutboxProof 0').outboxRoot,
    finalizeAt: 0,
    frontierReads: 0,
    queueReads: 0,
    processedReads: 0,
    batchReads: 0,
  }
  const service = new WithdrawalReadService({
    gateway: {
      client: async () =>
        ({
          getOutboxProof: async () => state.proof,
          getOutbox: async (filter: { cursor?: string | null }) => {
            state.filters.push(filter)
            const page = filter.cursor ? Number(filter.cursor) : 0
            const size = Math.ceil(state.items.length / state.pages) || 1
            return {
              unverified: {
                items: state.items.slice(page * size, (page + 1) * size),
                nextCursor: page + 1 < state.pages ? String(page + 1) : null,
              },
            }
          },
        }) as never,
    },
    reads: {
      isOutboxProcessed: async (id) => {
        state.processedReads++
        return state.processed.has(id.toString())
      },
      getReleaseQueue: async (_domainId, page, size) => {
        state.beforeQueueRead(state.queueReads++)
        return {
          head: state.queueHead,
          tail: state.queueHead + state.queue.length,
          list: state.queue
            .slice(page * size, (page + 1) * size)
            .map((id) => ({ outboxId: Hash.parse(id) })),
        }
      },
      getPauseState: async () => state.pause as never,
      getFrontierHeight: async () => {
        state.frontierReads++
        if (state.frontierFails) throw new Error('node down')
        return state.frontier
      },
      getBatch: async () => {
        state.batchReads++
        return state.batchRoot ? { outboxRoot: Hash.parse(state.batchRoot), finalizeAtHeight: state.finalizeAt } : null
      },
    },
  })
  return { service, state }
}

const item = (outboxId: string, kind = 'L1_WITHDRAWAL') => ({ outboxId, kind, batchId: 5n, verified: true, recipient: 'z1q', assetId: ZNN_ASSET, amount: '9' })

describe('WithdrawalReadService.list', () => {
  it('keeps only L1 withdrawals and names each one\'s state', async () => {
    const r = rig()
    r.state.items = [item('01'.repeat(32)), item('02'.repeat(32)), item('03'.repeat(32)), item('04'.repeat(32), 'L2_DELIVERY')]
    r.state.processed = new Set(['02'.repeat(32), '03'.repeat(32)])
    r.state.queue = ['02'.repeat(32)]
    const { withdrawals: list } = await r.service.list(1, 'z1q')
    expect(list.map((w) => [w.item.outboxId[0] + w.item.outboxId[1], w.state])).toEqual([
      ['01', 'relayable'],
      ['02', 'queued'],
      ['03', 'released'],
    ])
  })

  it('follows the cursor across pages', async () => {
    const r = rig()
    r.state.items = [item('01'.repeat(32)), item('02'.repeat(32)), item('03'.repeat(32))]
    r.state.pages = 3
    const list = await r.service.list(1, 'z1q')
    expect(list.withdrawals).toHaveLength(3)
    expect(list.more).toBe(false)
  })

  it('asks for the domain\'s outbox without a recipient', async () => {
    const r = rig()
    r.state.items = [{ ...item('01'.repeat(32)), recipient: 'z1other' }, item('02'.repeat(32))]
    const list = await r.service.list(1)
    expect(r.state.filters[0]).not.toHaveProperty('recipient')
    expect(list.withdrawals.map((w) => w.item.recipient)).toEqual(['z1other', 'z1q'])
    expect(list.more).toBe(false)
  })

  it('passes the recipient when given', async () => {
    const r = rig()
    await r.service.list(1, 'z1q')
    expect(r.state.filters[0]).toMatchObject({ recipient: 'z1q' })
  })

  it('stops once it holds more than the withdrawal limit', async () => {
    const r = rig()
    r.state.items = Array.from({ length: 250 }, (_, i) => item(i.toString(16).padStart(64, '0')))
    r.state.pages = 5
    const list = await r.service.list(1)
    expect(r.state.filters).toHaveLength(3)
    expect(list.withdrawals).toHaveLength(100)
    expect(list.more).toBe(true)
    expect(r.state.processedReads).toBe(100)
  })

  it('stops after the page limit', async () => {
    const r = rig()
    r.state.items = Array.from({ length: 6 }, (_, i) => item(i.toString(16).padStart(64, '0'), 'L2_DELIVERY'))
    r.state.pages = 6
    const list = await r.service.list(1)
    expect(r.state.filters).toHaveLength(5)
    expect(list.withdrawals).toEqual([])
    expect(list.more).toBe(true)
  })

  it('applies the withdrawal limit with a recipient too', async () => {
    const r = rig()
    r.state.items = Array.from({ length: 250 }, (_, i) => item(i.toString(16).padStart(64, '0')))
    r.state.pages = 5
    const list = await r.service.list(1, 'z1q')
    expect(r.state.filters).toHaveLength(3)
    expect(r.state.filters.every((f) => f.recipient === 'z1q')).toBe(true)
    expect(list.withdrawals).toHaveLength(100)
    expect(list.more).toBe(true)
  })

  it('reports no more when the outbox ends within the limits', async () => {
    const r = rig()
    r.state.items = Array.from({ length: 100 }, (_, i) => item(i.toString(16).padStart(64, '0')))
    r.state.pages = 2
    const list = await r.service.list(1)
    expect(r.state.filters).toHaveLength(2)
    expect(list.withdrawals).toHaveLength(100)
    expect(list.more).toBe(false)
  })

  it('reads one more page when exactly the limit is held and a cursor remains', async () => {
    const r = rig()
    r.state.items = Array.from({ length: 150 }, (_, i) => item(i.toString(16).padStart(64, '0')))
    r.state.pages = 3
    const list = await r.service.list(1)
    expect(r.state.filters).toHaveLength(3)
    expect(list.withdrawals).toHaveLength(100)
    expect(list.more).toBe(true)
  })

  it('returns nothing when the outbox holds no withdrawal', async () => {
    const r = rig()
    r.state.items = [item('04'.repeat(32), 'L2_DELIVERY')]
    expect(await r.service.list(1, 'z1q')).toEqual({ withdrawals: [], more: false })
  })
})

describe('WithdrawalReadService.relayPaused', () => {
  it('is true while a global or this domain\'s relay pause is in force, and false otherwise', async () => {
    const r = rig()
    expect(await r.service.relayPaused(1)).toBe(false)
    r.state.pause = { global: { relayPaused: true, relayEndHeight: 500 }, domains: [] }
    expect(await r.service.relayPaused(1)).toBe(true)
    r.state.pause = { global: null, domains: [{ domainId: 2, relayPaused: true, relayEndHeight: 500 }] }
    expect(await r.service.relayPaused(1)).toBe(false)
    r.state.pause = { global: null, domains: [{ domainId: 1, relayPaused: true, relayEndHeight: 500 }] }
    expect(await r.service.relayPaused(1)).toBe(true)
  })

  it('ignores a relay flag that is still set after its end height', async () => {
    const r = rig()
    r.state.pause = { global: { relayPaused: true, relayEndHeight: 90 }, domains: [] }
    expect(await r.service.relayPaused(1)).toBe(false)
    r.state.pause = { global: null, domains: [{ domainId: 1, relayPaused: true, relayEndHeight: 90 }] }
    expect(await r.service.relayPaused(1)).toBe(false)
    r.state.pause = { global: null, domains: [{ domainId: 1, relayPaused: true, relayEndHeight: 101 }] }
    expect(await r.service.relayPaused(1)).toBe(true)
  })

  it('lets a failed frontier read fail the call', async () => {
    const r = rig()
    r.state.frontierFails = true
    await expect(r.service.relayPaused(1)).rejects.toThrow('node down')
  })
})

describe('WithdrawalReadService.statesOf', () => {
  it('marks a withdrawal pending when Settlement holds no entry for its batch, whatever the gateway flag says', async () => {
    const r = rig()
    r.state.batchRoot = null
    const states = await r.service.statesOf(1, [item('01'.repeat(32))] as never)
    expect(states.get('01'.repeat(32))).toBe('pending')
    expect(r.state.processedReads).toBe(0)
    expect(r.state.queueReads).toBe(0)
  })

  it('reads Settlement for a withdrawal whose batch it holds, whatever the gateway flag says', async () => {
    const r = rig()
    r.state.processed = new Set(['01'.repeat(32)])
    const states = await r.service.statesOf(1, [{ ...item('01'.repeat(32)), verified: false }] as never)
    expect(states.get('01'.repeat(32))).toBe('released')
    expect(r.state.processedReads).toBe(1)
  })

  it('reads one batch once for several withdrawals in it', async () => {
    const r = rig()
    await r.service.statesOf(1, [item('01'.repeat(32)), item('02'.repeat(32))] as never)
    expect(r.state.batchReads).toBe(1)
  })

  it('gives other kinds no entry', async () => {
    const r = rig()
    const states = await r.service.statesOf(1, [item('04'.repeat(32), 'L2_DELIVERY')] as never)
    expect(states.size).toBe(0)
  })

  it('mixes pending and settled states across batches', async () => {
    const r = rig()
    r.state.processed = new Set(['02'.repeat(32)])
    const held = new Set([5n])
    r.service = new WithdrawalReadService({
      gateway: { client: async () => ({}) as never },
      reads: {
        isOutboxProcessed: async (id) => r.state.processed.has(id.toString()),
        getReleaseQueue: async () => ({ head: 0, tail: 0, list: [] }),
        getPauseState: async () => ({}) as never,
        getFrontierHeight: async () => 0,
        getBatch: async (_d, batchId) => (held.has(batchId) ? { outboxRoot: Hash.parse('00'.repeat(32)), finalizeAtHeight: 0 } : null),
      },
    })
    const states = await r.service.statesOf(1, [
      { ...item('01'.repeat(32)), batchId: 6n },
      item('02'.repeat(32)),
      item('03'.repeat(32)),
    ] as never)
    expect([...states.entries()].sort()).toEqual([
      ['01'.repeat(32), 'pending'],
      ['02'.repeat(32), 'released'],
      ['03'.repeat(32), 'relayable'],
    ])
  })

  it('marks a withdrawal whose batch the read refuses and keeps the other states', async () => {
    const r = rig()
    r.service = new WithdrawalReadService({
      gateway: { client: async () => ({}) as never },
      reads: {
        isOutboxProcessed: async () => false,
        getReleaseQueue: async () => ({ head: 0, tail: 0, list: [] }),
        getPauseState: async () => ({}) as never,
        getFrontierHeight: async () => 0,
        getBatch: async (_d, batchId) => {
          if (batchId === 6n) throw new BatchRefusedError('refused')
          return { outboxRoot: Hash.parse('00'.repeat(32)), finalizeAtHeight: 0 }
        },
      },
    })
    const states = await r.service.statesOf(1, [
      { ...item('01'.repeat(32)), batchId: 6n },
      item('02'.repeat(32)),
    ] as never)
    expect([...states.entries()].sort()).toEqual([
      ['01'.repeat(32), 'refused'],
      ['02'.repeat(32), 'relayable'],
    ])
  })

  it('agrees with list for the same items', async () => {
    const r = rig()
    r.state.items = [item('01'.repeat(32)), item('02'.repeat(32))]
    r.state.processed = new Set(['02'.repeat(32)])
    r.state.queue = ['02'.repeat(32)]
    const listed = (await r.service.list(1, 'z1q')).withdrawals
    const states = await r.service.statesOf(1, r.state.items as never)
    expect(listed.map((w) => [w.item.outboxId, w.state])).toEqual([...states.entries()])
  })

  it('marks an unregistered withdrawal awaiting finality until the frontier reaches its batch\'s finalizeAtHeight', async () => {
    const r = rig()
    r.state.frontier = 100
    r.state.finalizeAt = 101
    const items = [item('01'.repeat(32)), item('02'.repeat(32))] as never
    expect([...(await r.service.statesOf(1, items)).values()]).toEqual(['awaitingFinality', 'awaitingFinality'])
    expect(r.state.frontierReads).toBe(1)
    r.state.finalizeAt = 100
    expect([...(await r.service.statesOf(1, items)).values()]).toEqual(['relayable', 'relayable'])
  })

  it('keeps a withdrawal queued when releases move the queue between two page reads', async () => {
    const r = rig()
    r.state.queue = Array.from({ length: 150 }, (_, i) => i.toString(16).padStart(64, '0'))
    const waiting = r.state.queue[102]
    r.state.processed = new Set([waiting])
    r.state.beforeQueueRead = (reads) => {
      if (reads !== 1) return
      r.state.queue = r.state.queue.slice(5)
      r.state.queueHead = 5
    }
    expect((await r.service.statesOf(1, [item(waiting)] as never)).get(waiting)).toBe('queued')
  })

  it('does not call a withdrawal released when it is relayed during the read', async () => {
    const r = rig()
    const [relayed, other] = ['01'.repeat(32), '02'.repeat(32)]
    r.state.processed = new Set([other])
    // The relay lands once the queue read has its answer.
    r.state.beforeQueueRead = () =>
      queueMicrotask(() => {
        r.state.processed.add(relayed)
        r.state.queue = [relayed]
      })
    const states = await r.service.statesOf(1, [item(relayed), item(other)] as never)
    expect(states.get(relayed)).toBe('relayable')
    expect(states.get(other)).toBe('released')
  })

  it('reads no release queue when Settlement registered none of the withdrawals', async () => {
    const r = rig()
    await r.service.statesOf(1, [item('01'.repeat(32))] as never)
    expect(r.state.queueReads).toBe(0)
  })

  it('reads no frontier when no withdrawal\'s batch is held', async () => {
    const r = rig()
    r.state.batchRoot = null
    await r.service.statesOf(1, [item('01'.repeat(32))] as never)
    expect(r.state.frontierReads).toBe(0)
  })

  it('fails the whole read when the frontier read rejects', async () => {
    const r = rig()
    r.state.frontierFails = true
    await expect(r.service.statesOf(1, [item('01'.repeat(32))] as never)).rejects.toThrow('node down')
  })

  it('fails the whole read when a batch read rejects', async () => {
    const r = rig()
    r.service = new WithdrawalReadService({
      gateway: { client: async () => ({}) as never },
      reads: {
        isOutboxProcessed: async () => false,
        getReleaseQueue: async () => ({ head: 0, tail: 0, list: [] }),
        getPauseState: async () => ({}) as never,
        getFrontierHeight: async () => 0,
        getBatch: async () => {
          throw new Error('node down')
        },
      },
    })
    await expect(r.service.statesOf(1, [item('01'.repeat(32))] as never)).rejects.toThrow('node down')
  })
})

describe('WithdrawalReadService.withdrawalState', () => {
  const checked = (over: Partial<CheckedOutbox> & { kind?: string } = {}): CheckedOutbox => ({
    domainId: 1,
    batchId: 5n,
    outboxId: '01'.repeat(32),
    outboxRoot: '00'.repeat(32),
    message: { kind: over.kind ?? 'L1_WITHDRAWAL' } as never,
    finalized: false,
    processedOutbox: false,
    ...over,
  })

  it('is awaiting finality while the checked batch is not final', async () => {
    const r = rig()
    expect(await r.service.withdrawalState(checked({ finalized: false }))).toBe('awaitingFinality')
    expect(r.state.queueReads).toBe(0)
  })

  it('is relayable once final until Settlement registered the message, then queued or released', async () => {
    const r = rig()
    expect(await r.service.withdrawalState(checked({ finalized: true }))).toBe('relayable')
    expect(r.state.queueReads).toBe(0)
    expect(await r.service.withdrawalState(checked({ processedOutbox: true }))).toBe('released')
    r.state.queue = ['01'.repeat(32)]
    expect(await r.service.withdrawalState(checked({ processedOutbox: true }))).toBe('queued')
  })

  it('gives a message that is not an L1 withdrawal no state, a burn included', async () => {
    const r = rig()
    expect(await r.service.withdrawalState(checked({ kind: 'L1_BURN' }))).toBeNull()
    expect(await r.service.withdrawalState(checked({ kind: 'L2_DELIVERY' }))).toBeNull()
  })
})

describe('WithdrawalReadService.checkProof', () => {
  const requested = () => result<{ outboxId: string }>('outbox getOutboxProof 0').outboxId

  it('returns the proven message for a root-checked reply (Settlement entry built from the gateway answer)', async () => {
    const r = rig()
    const out = await r.service.checkProof(requested().toUpperCase())
    expect(out.checked).toBe(true)
    if (!out.checked) return
    expect(out.proof.outboxId).toBe(requested())
    expect(out.proof.message.kind).toBe('L2_DELIVERY')
    expect(out.proof.batchId).toBe(0n)
  })

  it("takes the message from the proven bytes, never from the reply's decoded field", async () => {
    const r = rig()
    r.state.proof = {
      ...r.state.proof,
      decoded: { ...(r.state.proof.decoded as object), kind: 'L1_WITHDRAWAL', recipient: 'z1qpeet8dcjg0m6x6m3tg437wnc42aa2nez2fzth', amount: '999' },
    }
    const out = await r.service.checkProof(requested())
    if (!out.checked) throw new Error('expected a checked proof')
    expect(out.proof.message.kind).toBe('L2_DELIVERY')
    expect(out.proof.message.recipient).toBeNull()
    expect(out.proof.message.amount).toBeNull()
  })

  it('refuses a proven message whose recomputed id is not the requested one', async () => {
    const r = rig()
    const other = 'ab'.repeat(32)
    const error = await r.service.checkProof(other).catch((e) => e)
    expect(error).toBeInstanceOf(OutboxProofError)
    expect(error.message).toContain(other)
    expect(error.message).toContain(requested())
  })

  it('refuses a proven message that does not decode', async () => {
    const r = rig()
    r.state.proof = { ...r.state.proof, message: '00' }
    await expect(r.service.checkProof(requested())).rejects.toThrow(OutboxProofError)
    await expect(r.service.checkProof(requested())).rejects.toThrow(/does not decode/)
  })

  it('returns the gateway answer unchecked when the root was not checked, with no decode', async () => {
    const r = rig()
    r.state.proof = { outboxId: requested(), unverified: { ...(r.state.proof as object), message: '00' }, check: { rootChecked: false } }
    const out = await r.service.checkProof(requested())
    expect(out.checked).toBe(false)
    expect(out.checked ? null : out.outboxId).toBe(requested())
  })

  it('builds the console message for a burn and gives it no recipient', async () => {
    const r = rig()
    const burn = Buffer.concat([
      Buffer.alloc(32, 0x33),
      Buffer.from('000000000000048c', 'hex'),
      Buffer.from('00000000', 'hex'),
      Buffer.from('02', 'hex'),
      Buffer.from('000000000000000000000000000000000000000000000102030405060708090a', 'hex'),
      Buffer.from('000000000000000000000000000000000000000000000000000000000000012c', 'hex'),
      Buffer.from('00000000', 'hex'),
    ])
    const id = settlement.outboxId(1, 2n, 1164n, 0).toString()
    r.state.proof = {
      domainId: 1,
      batchId: 2n,
      outboxId: id,
      outboxRoot: '00'.repeat(32),
      message: burn.toString('hex'),
      inclusionProof: '00000000',
      decoded: {},
      finalized: false,
      processedOutbox: false,
      check: { rootChecked: true },
    }
    const out = await r.service.checkProof(id)
    if (!out.checked) throw new Error('expected a checked proof')
    expect(out.proof.message).toMatchObject({
      kind: 'L1_BURN',
      recipient: null,
      targetContract: null,
      amount: '300',
      assetId: '000000000000000000000000000000000000000000000102030405060708090a',
    })
  })
  it('shows a proven message whose input index exceeds a safe integer, exactly', async () => {
    const r = rig()
    const index = 2n ** 60n
    const burn = Buffer.concat([
      Buffer.alloc(32, 0x33),
      Buffer.from(index.toString(16).padStart(16, '0'), 'hex'),
      Buffer.from('00000000', 'hex'),
      Buffer.from('02', 'hex'),
      Buffer.from('000000000000000000000000000000000000000000000102030405060708090a', 'hex'),
      Buffer.from('000000000000000000000000000000000000000000000000000000000000012c', 'hex'),
      Buffer.from('00000000', 'hex'),
    ])
    const id = settlement.outboxId(1, 2n, index, 0).toString()
    r.state.proof = {
      domainId: 1,
      batchId: 2n,
      outboxId: id,
      outboxRoot: '00'.repeat(32),
      message: burn.toString('hex'),
      inclusionProof: '00000000',
      decoded: {},
      finalized: false,
      processedOutbox: false,
      check: { rootChecked: true },
    }
    const out = await r.service.checkProof(id)
    if (!out.checked) throw new Error('expected a checked proof')
    expect(out.proof.message.inputIndex).toBe(index)
  })

  it('checks a proof whose batch id and input index are 2^64 - 1 without narrowing them', async () => {
    const MAX = 2n ** 64n - 1n
    const message = Buffer.from(
      new ZenoWriter()
        .bytes32(new Uint8Array(32).fill(0x33))
        .u64(MAX)
        .u32(0)
        .u8(2)
        .bytes32(Buffer.from(BURN_ASSET, 'hex'))
        .u256(300n)
        .bytes(new Uint8Array())
        .finish()
    )
    const root = settlement.outboxProofRoot(message, Buffer.from('00000000', 'hex')).toString()
    const id = settlement.outboxId(1, MAX, MAX, 0).toString()
    const reply = {
      domainId: 1,
      batchId: MAX.toString(),
      outboxId: id,
      outboxRoot: root,
      message: message.toString('hex'),
      inclusionProof: '00000000',
      decoded: {
        outboxId: id,
        sourceContract: BURN_SOURCE,
        inputIndex: MAX.toString(),
        outboxIndex: 0,
        kind: 'L1_BURN',
        targetContract: null,
        recipient: null,
        assetId: BURN_ASSET,
        amount: '300',
        payload: '',
      },
      processedOutbox: false,
    }
    const { client } = replayClient([
      { name: 'max burn proof', method: 'zeno_getOutboxProof', params: [id], response: { result: reply } },
    ])
    const source = {
      ...settlementOf({}),
      batch: async () => burnEntry({ outboxRoot: Hash.parse(root) }),
      nextBatchId: async () => 2n ** 64n,
    }
    const gateway = new GatewayClient(client, { settlement: source })
    const service = new WithdrawalReadService({ gateway: { client: async () => gateway }, reads: {} as never })
    const out = await service.checkProof(id)
    expect(out.checked).toBe(true)
    if (!out.checked) return
    expect(out.proof.batchId).toBe(MAX)
    expect(out.proof.message.inputIndex).toBe(MAX)
    expect(out.proof.message.kind).toBe('L1_BURN')
  })
})
