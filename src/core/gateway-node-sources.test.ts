import { afterEach, describe, expect, it, vi } from 'vitest'
import { Hash } from 'znn-typescript-sdk'
import { nodeSources } from './gateway-service'
import { ZenonService } from './zenon-service'

const reads = vi.hoisted(() => ({
  height: vi.fn(async () => 7),
  batch: vi.fn(async () => null),
  nextBatchId: vi.fn(async () => 3n),
  runtimeKind: vi.fn(async () => 0),
  processedOutbox: vi.fn(async () => true),
  send: vi.fn(async () => null),
}))

vi.mock('zeno-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('zeno-client')>()),
  nodeSettlementSource: () => reads,
  nodeSendSource: () => reads.send,
}))

describe('nodeSources', () => {
  afterEach(() => vi.restoreAllMocks())

  /** Every read waits for the node connection first. */
  function connect() {
    const order: string[] = []
    const ready = vi.fn(async () => {
      order.push('ready')
    })
    for (const read of Object.values(reads)) read.mockImplementation((async () => order.push('read')) as never)
    vi.spyOn(ZenonService, 'getInstance').mockReturnValue({
      getZenon: () => ({ ledger: {} }),
      ensureInitialized: ready,
    } as never)
    return { order, ready }
  }

  it('initializes the node connection before each Settlement read and send read', async () => {
    const { order, ready } = connect()
    const { settlement, sends } = nodeSources()
    const hash = Hash.parse('ab'.repeat(32))
    const calls: [string, () => Promise<unknown>][] = [
      ['height', () => settlement.height()],
      ['batch', () => settlement.batch(1, 0n, 7)],
      ['nextBatchId', () => settlement.nextBatchId(1, 7)],
      ['runtimeKind', () => settlement.runtimeKind(1, 7)],
      ['processedOutbox', () => settlement.processedOutbox(hash, 7)],
      ['sends', () => sends(hash)],
    ]
    for (const [name, run] of calls) {
      order.length = 0
      await run()
      expect(order, name).toEqual(['ready', 'read'])
    }
    expect(ready).toHaveBeenCalledTimes(calls.length)
  })

  it('passes each read its arguments', async () => {
    connect()
    const { settlement, sends } = nodeSources()
    const hash = Hash.parse('cd'.repeat(32))
    await settlement.batch(2, 5n, 9)
    await settlement.processedOutbox(hash, 9)
    await sends(hash)
    expect(reads.batch).toHaveBeenCalledWith(2, 5n, 9)
    expect(reads.processedOutbox).toHaveBeenCalledWith(hash, 9)
    expect(reads.send).toHaveBeenCalledWith(hash)
  })
})
