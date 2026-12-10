import { describe, expect, it } from 'vitest'
import { GatewayClient, GatewayVerificationError } from 'zeno-client'
import { Hash, settlement } from 'znn-typescript-sdk'
import { replayClient, settlementOf } from '../../test/replay-client'
import type { RecordedCall } from '../../test/replay-client'
import {
  BURN_ASSET,
  BURN_BATCH,
  BURN_OUTBOX_ROOT,
  BURN_PROOF,
  burnAnswer as builtBurn,
  burnEntry,
  burnMessage,
  burnOutboxId,
} from '../../test/burn'

const BATCH = BURN_BATCH
const outboxId = burnOutboxId
const message = burnMessage
const PROOF = BURN_PROOF
const VECTOR_OUTBOX_ROOT = BURN_OUTBOX_ROOT

/** Settlement holding batch 2 with the vector's outbox root. */
const holding = (outboxRoot = VECTOR_OUTBOX_ROOT) =>
  settlementOf({ [BATCH]: burnEntry({ outboxRoot: Hash.parse(outboxRoot) }) }, { nextBatchId: BATCH + 1 })

function read(answer: RecordedCall, source = holding()) {
  const { client } = replayClient([answer])
  return new GatewayClient(client, { settlement: source }).getOutboxProof(outboxId)
}

describe('the linked client reading an L1 burn (Settlement holds the vector root, not a gateway answer)', () => {
  it('folds the message to the vector root', () => {
    expect(settlement.outboxProofRoot(message, Buffer.from(PROOF, 'hex')).toString()).toBe(VECTOR_OUTBOX_ROOT)
  })

  it('returns the burn root-checked with its asset and amount and no recipient', async () => {
    const answer = await read(builtBurn())
    expect(answer.check).toEqual({ rootChecked: true })
    expect(answer).toMatchObject({
      decoded: { kind: 'L1_BURN', assetId: BURN_ASSET, amount: '300', recipient: null, targetContract: null },
    })
  })

  it('leaves the burn unchecked while Settlement does not hold its batch', async () => {
    const answer = await read(builtBurn(), settlementOf({}, { nextBatchId: BATCH }))
    expect(answer.check.rootChecked).toBe(false)
    expect(answer).toHaveProperty('unverified')
  })

  it('refuses a burn Settlement records another root for', async () => {
    const error = await read(builtBurn(), holding('ee'.repeat(32))).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GatewayVerificationError)
    expect((error as GatewayVerificationError).check).toBe('batch root')
  })

  it('refuses a burn whose amount the gateway changed', async () => {
    const error = await read(builtBurn((r) => { r.decoded.amount = '301' })).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GatewayVerificationError)
  })
})
