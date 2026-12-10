import { afterEach, describe, expect, it, vi } from 'vitest'
import { GatewayClient } from 'zeno-client'
import type { SettlementBatchEntry, SettlementSource } from 'zeno-client'
import { entryOf, recordedSends, replayClient, result, settlementOf } from '../../test/replay-client'
import { TxTrackerService } from './tx-tracker-service'
import type { TrackerDeps } from './tx-tracker-service'

const SEND = result<{ sendHash: string }>('getReceipt success').sendHash

/**
 * The tracker over the real client and the recorded gateway. The
 * Settlement stand-in holds entries built from the gateway's own
 * answers once `hold` is called, so the check outcome moves with the
 * node, not with the gateway.
 */
function track() {
  let entry: SettlementBatchEntry | null = null
  const settlement: SettlementSource = {
    ...settlementOf({}),
    batch: async () => entry,
    nextBatchId: async () => (entry ? 1n : 0n),
  }
  const { client } = replayClient()
  const gateway = new GatewayClient(client, { settlement, sends: recordedSends })
  let now = 0
  const deps: TrackerDeps = {
    ledger: { getSend: async () => ({ received: true, createsInput: true }) },
    gateway: { client: async () => gateway },
    sleep: async () => undefined,
    pollIntervalMs: 1,
    now: () => now,
  }
  return {
    tracker: new TxTrackerService(deps),
    at: (ms: number) => {
      now = ms
    },
    hold: () => {
      entry = entryOf(result('getBatch by id'))
    },
  }
}

describe('TxTrackerService over the replayed client (Settlement built from the gateway answers)', () => {
  afterEach(() => vi.restoreAllMocks())

  it('does not fail an honest latest receipt while the node catches up, and verifies it once Settlement holds the batch', async () => {
    const { tracker, at, hold } = track()
    const first = await tracker.snapshot(SEND)
    expect(first.proof?.state).toBe('waiting')
    expect(first.stage).toBe('received')
    at(60_000)
    expect((await tracker.snapshot(SEND)).proof?.state).toBe('waiting')
    hold()
    at(61_000)
    const last = await tracker.snapshot(SEND)
    expect(last.proof).toEqual({ state: 'verified' })
    expect(last.stage).toBe('submitted')
  })
})
