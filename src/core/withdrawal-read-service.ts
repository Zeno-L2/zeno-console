import { Hash, settlement } from 'znn-typescript-sdk'
import type { SettlementPauseInfo } from 'znn-typescript-sdk'
import { OutboxKind, decodeOutboxMessage } from 'zeno-client'
import type { GatewayClient, OutboxItem, OutboxJson, OutboxMessage, OutboxProofReply } from 'zeno-client'
import { GatewayService } from './gateway-service'
import { BatchRefusedError, SettlementService } from './settlement-service'
import { inForce } from './pause'
import { readReleaseQueue } from './release-queue'
import type { ReleaseQueuePage } from './release-queue'

const fromHex = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'))

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')

/**
 * Where one withdrawal stands:
 *
 * - `pending`: Settlement on the node does not hold its batch yet.
 * - `awaitingFinality`: the batch is accepted but not final, and
 *   Settlement refuses a relay until it is.
 * - `relayable`: the batch is final and Settlement has not registered
 *   the message.
 * - `queued`: Settlement registered it and holds it in the release queue.
 * - `released`: registered and no longer queued.
 * - `refused`: the console refused the node's record of its batch (an
 *   id out of range, an unsafe field, or another batch or domain), so
 *   no state is shown.
 */
export type WithdrawalState = 'pending' | 'awaitingFinality' | 'relayable' | 'queued' | 'released' | 'refused'

export interface Withdrawal {
  item: OutboxItem
  state: WithdrawalState
}

/** At most this many withdrawals are listed. */
export const WITHDRAWAL_LIST_LIMIT = 100
/** At most this many gateway outbox pages are read for one list. */
export const OUTBOX_PAGE_LIMIT = 5

/** The newest withdrawals read, and whether the read stopped before the end of the outbox. */
export interface WithdrawalList {
  withdrawals: Withdrawal[]
  more: boolean
}

export interface WithdrawalReads {
  isOutboxProcessed(outboxId: Hash): Promise<boolean>
  getReleaseQueue(
    domainId: number,
    pageIndex: number,
    pageSize: number
  ): Promise<ReleaseQueuePage<{ outboxId: Hash }>>
  getPauseState(): Promise<SettlementPauseInfo>
  getFrontierHeight(): Promise<number>
  /**
   * The batch entry Settlement holds, for the outbox root and the
   * height at which the batch is final.
   */
  getBatch(domainId: number, batchId: bigint): Promise<{ outboxRoot: Hash; finalizeAtHeight: number } | null>
}

/** An outbox message the console decoded from the proven bytes. */
export interface CheckedOutbox {
  domainId: number
  batchId: bigint
  outboxId: string
  outboxRoot: string
  message: OutboxJson
  finalized: boolean
  processedOutbox: boolean
}

/**
 * The console's read of an outbox proof. `checked` is false when
 * Settlement on the node does not hold the batch, so the answer is the
 * gateway's word.
 */
export type OutboxCheck =
  | { checked: true; proof: CheckedOutbox; raw: Exclude<OutboxProofReply, { unverified: unknown }> }
  | { checked: false; outboxId: string; raw: OutboxProofReply }

/** Raised when an outbox inclusion proof fails a check. */
export class OutboxProofError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OutboxProofError'
  }
}

/**
 * Rebuilds the batch's outbox root from the message and its inclusion
 * proof, and compares it with the root the gateway named. Returns the
 * rebuilt root. Throws OutboxProofError.
 */
export function rebuildOutboxRoot(proof: { message: string; inclusionProof: string; outboxRoot: string }): string {
  let rebuilt: string
  try {
    rebuilt = settlement.outboxProofRoot(fromHex(proof.message), fromHex(proof.inclusionProof)).toString()
  } catch (error) {
    throw new OutboxProofError(`The inclusion proof is malformed: ${(error as Error).message}`)
  }
  if (rebuilt !== proof.outboxRoot.toLowerCase()) {
    throw new OutboxProofError('The inclusion proof does not rebuild the outbox root the gateway named.')
  }
  return rebuilt
}

/**
 * Compares a rebuilt root with Settlement's entry for the batch. Throws
 * OutboxProofError when the entry is null or its root differs.
 */
export function matchSettlementRoot(batchId: bigint, rebuilt: string, entry: { outboxRoot: Hash } | null): void {
  if (!entry) throw new OutboxProofError(`Settlement has no batch ${batchId}.`)
  if (entry.outboxRoot.toString() !== rebuilt) {
    throw new OutboxProofError('The outbox root does not match the one Settlement recorded for the batch.')
  }
}

export interface WithdrawalReadDeps {
  gateway: { client(): Promise<Pick<GatewayClient, 'getOutbox' | 'getOutboxProof'>> }
  reads: WithdrawalReads
}

/** The read-only half of the withdrawal flow: states, pause and proof checks. */
export class WithdrawalReadService {
  private static instance: WithdrawalReadService | null = null

  constructor(private readonly deps: WithdrawalReadDeps) {}

  static getInstance(): WithdrawalReadService {
    if (!WithdrawalReadService.instance) {
      const settlementService = SettlementService.getInstance()
      WithdrawalReadService.instance = new WithdrawalReadService({
        gateway: GatewayService.getInstance(),
        reads: {
          isOutboxProcessed: (id) => settlementService.isOutboxProcessed(id),
          getReleaseQueue: (domainId, page, size) => settlementService.getReleaseQueue(domainId, page, size),
          getPauseState: () => settlementService.getPauseState(),
          getFrontierHeight: () => settlementService.getFrontierHeight(),
          getBatch: (domainId, batchId) => settlementService.getBatch(domainId, batchId),
        },
      })
    }
    return WithdrawalReadService.instance
  }

  /** The domain's L1 withdrawals, or only those addressed to `recipient`, newest first, each with its state, within the bounds. */
  async list(domainId: number, recipient?: string): Promise<WithdrawalList> {
    const client = await this.deps.gateway.client()
    const items: OutboxItem[] = []
    let cursor: string | null | undefined
    let pages = 0
    do {
      const page = (await client.getOutbox({ domainId, ...(recipient ? { recipient } : {}), toBatch: 'latest', cursor }))
        .unverified
      items.push(...page.items.filter((i) => i.kind === 'L1_WITHDRAWAL'))
      cursor = page.nextCursor
      pages++
    } while (cursor && items.length <= WITHDRAWAL_LIST_LIMIT && pages < OUTBOX_PAGE_LIMIT)

    const more = items.length > WITHDRAWAL_LIST_LIMIT || !!cursor
    const kept = items.slice(0, WITHDRAWAL_LIST_LIMIT)
    if (kept.length === 0) return { withdrawals: [], more }
    const states = await this.statesOf(domainId, kept)
    return { withdrawals: kept.map((item) => ({ item, state: states.get(item.outboxId) as WithdrawalState })), more }
  }

  /**
   * State of each L1_WITHDRAWAL item, keyed by outboxId. Other kinds
   * have no entry. A withdrawal is pending until Settlement holds its
   * batch; the gateway's `verified` flag is not read. An unregistered
   * withdrawal is `awaitingFinality` until the node's frontier reaches
   * its batch's `finalizeAtHeight`. A withdrawal whose batch the batch
   * read refuses is `refused`, and the others keep their states.
   */
  async statesOf(domainId: number, items: OutboxItem[]): Promise<Map<string, WithdrawalState>> {
    const withdrawals = items.filter((i) => i.kind === 'L1_WITHDRAWAL')
    const states = new Map<string, WithdrawalState>()
    // The finalizeAtHeight of each batch Settlement holds.
    const held = new Map<bigint, number>()
    const refused = new Set<bigint>()
    await Promise.all(
      [...new Set(withdrawals.map((i) => i.batchId))].map(async (batchId) => {
        try {
          const entry = await this.deps.reads.getBatch(domainId, batchId)
          if (entry !== null) held.set(batchId, entry.finalizeAtHeight)
        } catch (error) {
          if (!(error instanceof BatchRefusedError)) throw error
          refused.add(batchId)
        }
      })
    )
    const open = withdrawals.filter((i) => held.has(i.batchId))
    for (const item of withdrawals) {
      if (refused.has(item.batchId)) states.set(item.outboxId, 'refused')
      else if (!held.has(item.batchId)) states.set(item.outboxId, 'pending')
    }
    if (open.length === 0) return states

    const processed = new Set<string>()
    const [frontier] = await Promise.all([
      this.deps.reads.getFrontierHeight(),
      ...open.map(async ({ outboxId }) => {
        if (await this.deps.reads.isOutboxProcessed(Hash.parse(outboxId))) processed.add(outboxId)
      }),
    ])
    // Read after the registrations, so that one made in between is not taken for a release.
    const queued = processed.size > 0 ? await this.queuedIds(domainId) : new Set<string>()
    for (const { outboxId, batchId } of open) {
      if (queued.has(outboxId)) states.set(outboxId, 'queued')
      else if (processed.has(outboxId)) states.set(outboxId, 'released')
      else if (frontier >= (held.get(batchId) as number)) states.set(outboxId, 'relayable')
      else states.set(outboxId, 'awaitingFinality')
    }
    return states
  }

  /** The state of a checked message; null unless it is a withdrawal. */
  async withdrawalState(proof: CheckedOutbox): Promise<WithdrawalState | null> {
    if (proof.message.kind !== 'L1_WITHDRAWAL') return null
    if (!proof.processedOutbox) return proof.finalized ? 'relayable' : 'awaitingFinality'
    return (await this.queuedIds(proof.domainId)).has(proof.outboxId) ? 'queued' : 'released'
  }

  private async queuedIds(domainId: number): Promise<Set<string>> {
    const queue = await readReleaseQueue((page, size) =>
      this.deps.reads.getReleaseQueue(domainId, page, size)
    )
    return new Set(queue.map((entry) => entry.outboxId.toString()))
  }

  /** True when a relay pause is in force globally or for the domain. */
  async relayPaused(domainId: number): Promise<boolean> {
    const [pause, frontier] = await Promise.all([
      this.deps.reads.getPauseState(),
      this.deps.reads.getFrontierHeight(),
    ])
    const global = pause.global
    if (global && inForce(global.relayPaused, global.relayEndHeight, frontier)) return true
    return pause.domains.some(
      (d) => d.domainId === domainId && inForce(d.relayPaused, d.relayEndHeight, frontier)
    )
  }

  /**
   * Reads the proof through the client, which checks it against the
   * root Settlement records. When the root was checked, decodes the
   * proven message, recomputes its outbox id and compares it with the
   * requested id. Throws OutboxProofError when the proven bytes are not
   * the requested message.
   */
  async checkProof(outboxId: string): Promise<OutboxCheck> {
    const id = outboxId.toLowerCase()
    const client = await this.deps.gateway.client()
    const reply = await client.getOutboxProof(id)
    if ('unverified' in reply || !reply.check.rootChecked) {
      return { checked: false, outboxId: reply.outboxId, raw: reply }
    }
    let msg: OutboxMessage
    try {
      msg = decodeOutboxMessage(fromHex(reply.message))
    } catch (error) {
      throw new OutboxProofError(`The proven message does not decode: ${(error as Error).message}`)
    }
    const got = settlement.outboxId(reply.domainId, reply.batchId, msg.inputIndex, msg.outboxIndex).toString()
    if (got !== id) throw new OutboxProofError(`The proven message is outbox message ${got}, not ${id}.`)
    return {
      checked: true,
      proof: {
        domainId: reply.domainId,
        batchId: reply.batchId,
        outboxId: id,
        outboxRoot: reply.outboxRoot,
        message: outboxJsonOf(id, msg),
        finalized: reply.finalized,
        processedOutbox: reply.processedOutbox,
      },
      raw: reply,
    }
  }
}

/** The proven message as gateway JSON, built from the decoded bytes. */
function outboxJsonOf(outboxId: string, msg: OutboxMessage): OutboxJson {
  const base = {
    outboxId,
    sourceContract: toHex(msg.sourceContract.getBytes()),
    inputIndex: msg.inputIndex,
    outboxIndex: msg.outboxIndex,
    payload: toHex(msg.payload),
  }
  switch (msg.kind) {
    case OutboxKind.L2_DELIVERY:
      return { ...base, kind: 'L2_DELIVERY', targetContract: toHex(msg.targetContract.getBytes()), recipient: null, assetId: null, amount: null }
    case OutboxKind.L1_WITHDRAWAL:
      return {
        ...base,
        kind: 'L1_WITHDRAWAL',
        targetContract: null,
        recipient: msg.recipient.toString(),
        assetId: toHex(msg.assetId.getBytes()),
        amount: msg.amount.toString(),
      }
    case OutboxKind.L1_BURN:
      return { ...base, kind: 'L1_BURN', targetContract: null, recipient: null, assetId: toHex(msg.assetId.getBytes()), amount: msg.amount.toString() }
  }
}
