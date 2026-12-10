import { isDeepStrictEqual } from 'node:util'
import type { Client } from 'znn-typescript-sdk'
import type { SendBlock, SendSource, SettlementBatchEntry, SettlementSource } from 'zeno-client'
import { Address, BlockTypeEnum, Hash, SETTLEMENT_ADDRESS, SettlementContract, ZNN_ZTS } from 'znn-typescript-sdk'
import { MissingSendError } from '../src/core/tx-tracker-service'
import recorded from './fixtures/gateway-go.json'

/**
 * A gateway transport that answers from the responses zeno-executor's
 * gateway recorded. It stands where HttpClient stands, so GatewayClient's
 * proof checks, root checks and error mapping all run for real.
 */
export interface RecordedCall {
  name: string
  method: string
  params: unknown[]
  response: { result?: unknown; error?: { code: number; message: string } }
}

/**
 * The result keys whose value is a u64: a decimal string on the wire, a
 * bigint in the client. Mirrors zeno-client's src/gateway/wire.ts.
 */
export const U64_KEYS: ReadonlySet<string> = new Set([
  'batchId', 'firstInputSeq', 'lastInputSeq', 'inconsistentAt', 'globalInputIndex', 'inputIndex', 'gasUsed',
  'momentumHeight', 'momentumTime', 'plasmaLimit', 'totalSize', 'bytes', 'purchased', 'used',
])

/**
 * `value` with each bigint rendered as its decimal string: the
 * shape the gateway sends.
 */
export const wire = <T = unknown>(value: unknown): T =>
  JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v)))

const CANONICAL_U64 = /^(?:0|[1-9][0-9]*)$/

/**
 * `value` with each canonical decimal string under a u64 key as a
 * bigint: the shape the client hands out. Records and lists are copied.
 */
export function decoded<T = unknown>(value: unknown): T {
  if (Array.isArray(value)) return value.map((item) => decoded(item)) as T
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      out[key] = U64_KEYS.has(key) && typeof item === 'string' && CANONICAL_U64.test(item) ? BigInt(item) : decoded(item)
    }
    return out as T
  }
  return value as T
}

export const calls = recorded.calls as unknown as RecordedCall[]

export const call = (name: string): RecordedCall => {
  const found = calls.find((c) => c.name === name)
  if (!found) throw new Error(`no recorded call named ${name}`)
  return found
}

export const result = <T = Record<string, any>>(name: string): T => // eslint-disable-line @typescript-eslint/no-explicit-any
  (call(name).response as { result: T }).result

/** A copy of a recorded call with its result edited, for a tampered or altered response. */
export function altered(name: string, edit: (result: Record<string, any>) => void): RecordedCall { // eslint-disable-line @typescript-eslint/no-explicit-any
  const source = call(name)
  const response = structuredClone(source.response) as { result: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any
  edit(response.result)
  return { ...source, response }
}

/** A recorded call that answers a list method with an empty page. */
export function emptyPage(method: string, filter: Record<string, unknown>): RecordedCall {
  return {
    name: `${method} empty page`,
    method,
    params: [filter],
    response: { result: { domainId: filter.domainId, batchId: '3', verified: true, items: [], nextCursor: null } },
  }
}

const withoutLatest = (params: unknown[]) => (params[params.length - 1] === 'latest' ? params.slice(0, -1) : params)

/** The request log and the transport. `extra` calls take precedence over the recording. */
export function replayClient(extra: RecordedCall[] = []) {
  const requests: { method: string; params: unknown[] }[] = []
  const client = {
    async sendRequest(method: string, params: unknown[] = []) {
      requests.push({ method, params })
      // The gateway reads at latest when the tag is left out, so the two requests are one.
      // The client then asks again for the batch it resolved
      // `latest` to.
      const last = params[params.length - 1]
      const match = [...extra, ...calls].find(
        (c) =>
          c.method === method &&
          (isDeepStrictEqual(withoutLatest(c.params), withoutLatest(params)) ||
            (typeof last === 'string' &&
              (c.response.result as { batchId?: unknown } | undefined)?.batchId === last &&
              isDeepStrictEqual(withoutLatest(c.params), params.slice(0, -1))))
      )
      if (!match) throw { code: -32601, message: `no recorded call for ${method} ${JSON.stringify(params)}` }
      if (match.response.error) throw match.response.error
      return match.response.result
    },
  } as Client
  return { client, requests }
}

/** A Settlement entry for the commitments of `batch`. */
export const entryOf = (batch: Record<string, any>, finalized = false): SettlementBatchEntry => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  preStateRoot: Hash.parse(batch.preStateRoot),
  postStateRoot: Hash.parse(batch.postStateRoot),
  receiptRoot: Hash.parse(batch.receiptRoot),
  outboxRoot: Hash.parse(batch.outboxRoot),
  daHash: Hash.parse(batch.daHash),
  finalizeAtHeight: finalized ? 0n : 2n ** 64n - 1n,
})

/** Settlement at momentum height 1000 holding `entries`. */
export function settlementOf(
  entries: Record<number, SettlementBatchEntry>,
  options: { nextBatchId?: number; processed?: Set<string> } = {}
): SettlementSource {
  const next = options.nextBatchId ?? Math.max(-1, ...Object.keys(entries).map(Number)) + 1
  return {
    height: async () => 1000,
    batch: async (_domainId, batchId) => (entries as Record<string, SettlementBatchEntry>)[batchId.toString()] ?? null,
    nextBatchId: async () => BigInt(next),
    runtimeKind: async () => 0,
    processedOutbox: async (outboxId) => options.processed?.has(outboxId.toString()) ?? false,
  }
}

/**
 * Entries built from the gateway's own answers `getBatch by id` (batch
 * 0) and `getBatch latest` (batch 3), nextBatchId 4.
 */
export const settlementFromGateway = (): SettlementSource =>
  settlementOf({ 0: entryOf(result('getBatch by id')), 3: entryOf(result('getBatch latest')) }, { nextBatchId: 4 })

/**
 * The outbox scenario: an entry built from the gateway's own answer
 * `outbox getBatch` (batch 0), nextBatchId 1.
 */
export const outboxSettlement = (options: { processed?: Set<string> } = {}): SettlementSource =>
  settlementOf({ 0: entryOf(result('outbox getBatch')) }, { nextBatchId: 1, processed: options.processed })

/**
 * The node's copy of a ChunkedInputFinalize send of the recorded
 * receipt's payload to `domainId`, from the recorded sender with 1 ZNN.
 */
export const finalizeSend = (domainId: number): SendBlock => {
  const recordedReceipt = result('getReceipt success')
  const callData = SettlementContract.encodeCall('ChunkedInputFinalize', [domainId, '0x' + recordedReceipt.input.payloadHash])
  return {
    blockType: BlockTypeEnum.UserSend,
    address: Address.parse(recordedReceipt.sender),
    toAddress: SETTLEMENT_ADDRESS,
    tokenStandard: ZNN_ZTS,
    amount: 1n,
    data: Uint8Array.from(Buffer.from(callData.replace(/^0x/, ''), 'hex')),
  }
}

/** The node's send blocks: the recorded send, and no other. */
export const recordedSends: SendSource = async (hash) => {
  if (hash.toString() !== result('getReceipt success').sendHash) throw new MissingSendError()
  return finalizeSend(1)
}
