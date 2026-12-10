import { ZenoWriter } from 'zeno-client'
import type { SettlementBatchEntry } from 'zeno-client'
import { Hash, settlement } from 'znn-typescript-sdk'
import type { RecordedCall } from './replay-client'

/**
 * An L1 burn built from the execution vector CV-CUSTODY-7 (the recorded
 * gateway's outbox scenario emits none): domain 1, batch 2, input 1164,
 * a burn of 300 of one asset from the contract 33..33. The Settlement
 * side holds the vector's own outbox root, not a root taken from a
 * gateway answer.
 */
export const BURN_BATCH = 2
export const BURN_INPUT_INDEX = 1164n
export const BURN_OUTBOX_ROOT = 'b17d99ec2d5127bb8c0a6b142450bef388587a645be812d0bbfafa8684542b2b'
export const BURN_ASSET = '00'.repeat(22) + '0102030405060708090a'
export const BURN_PROOF = '00000000'
export const BURN_SOURCE = '33'.repeat(32)

export const burnMessage = Buffer.from(
  new ZenoWriter()
    .bytes32(new Uint8Array(32).fill(0x33))
    .u64(BURN_INPUT_INDEX)
    .u32(0)
    .u8(2)
    .bytes32(Buffer.from(BURN_ASSET, 'hex'))
    .u256(300n)
    .bytes(new Uint8Array())
    .finish()
)
export const burnOutboxId = settlement.outboxId(1, BigInt(BURN_BATCH), BURN_INPUT_INDEX, 0).toString()

/** The burn as the gateway's JSON form: a u64 is a decimal string. */
export const burnJson = {
  outboxId: burnOutboxId,
  sourceContract: BURN_SOURCE,
  inputIndex: BURN_INPUT_INDEX.toString(),
  outboxIndex: 0,
  kind: 'L1_BURN',
  targetContract: null,
  recipient: null,
  assetId: BURN_ASSET,
  amount: '300',
  payload: '',
}

/** The gateway's answer for the burn's outbox proof, as JSON. */
export function burnAnswer(edit: (reply: Record<string, any>) => void = () => undefined): RecordedCall { // eslint-disable-line @typescript-eslint/no-explicit-any
  const reply: Record<string, any> = { // eslint-disable-line @typescript-eslint/no-explicit-any
    domainId: 1,
    batchId: String(BURN_BATCH),
    outboxId: burnOutboxId,
    outboxRoot: BURN_OUTBOX_ROOT,
    message: burnMessage.toString('hex'),
    inclusionProof: BURN_PROOF,
    decoded: { ...burnJson },
    processedOutbox: false,
  }
  edit(reply)
  return { name: 'built burn outbox proof', method: 'zeno_getOutboxProof', params: [burnOutboxId], response: { result: reply } }
}

const ZERO = Hash.parse('00'.repeat(32))

/**
 * A Settlement entry for the burn's batch, with the vector's outbox
 * root unless another is given.
 */
export const burnEntry = (
  over: Partial<Pick<SettlementBatchEntry, 'outboxRoot' | 'receiptRoot' | 'daHash'>> = {}
): SettlementBatchEntry => ({
  preStateRoot: ZERO,
  postStateRoot: ZERO,
  receiptRoot: ZERO,
  outboxRoot: Hash.parse(BURN_OUTBOX_ROOT),
  daHash: ZERO,
  finalizeAtHeight: 2n ** 64n - 1n,
  ...over,
})
