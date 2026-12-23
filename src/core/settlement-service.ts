import { Address } from 'znn-typescript-sdk'
import type { Hash, SettlementApi } from 'znn-typescript-sdk'
import type {
  SettlementAssetInfo,
  SettlementBatch,
  SettlementBatchList,
  SettlementChunkedInputRecord,
  SettlementChunkedInputRecordList,
  SettlementDomainInfo,
  SettlementDomainInfoList,
  SettlementExecutorList,
  SettlementFeeInfo,
  SettlementPauseInfo,
  SettlementPeripheryConfig,
  SettlementReleaseQueue,
  SettlementTimeChallengeList,
} from 'znn-typescript-sdk'
import { DEFAULT_PAGE_SIZE } from '../config'
import { ChainService } from './chain-service'

/**
 * The node's batch answer was refused: an id out of range, an unsafe
 * field, or the record of another batch or domain.
 */
export class BatchRefusedError extends Error {}

/** What JSON-RPC answers for a method the node does not have. */
const METHOD_NOT_FOUND = -32601

/**
 * Settlement's API of a node, with one error in plain words: every read
 * fails on a node whose version is older than Settlement.
 */
function explained(api: SettlementApi): SettlementApi {
  return new Proxy(api, {
    get(target, name) {
      const member = Reflect.get(target, name)
      if (typeof member !== 'function') return member
      return async (...args: unknown[]) => {
        try {
          return await member.apply(target, args)
        } catch (err) {
          if ((err as { code?: unknown } | null)?.code !== METHOD_NOT_FOUND) throw err
          throw new Error('This node does not know Settlement. Its version may be too old, so choose another node in the top bar.')
        }
      }
    },
  })
}

/**
 * The u64 fields of a batch record that the node's RPC carries as JSON
 * numbers.
 */
export const BATCH_U64_FIELDS = ['batchId', 'firstInputSeq', 'lastInputSeq', 'submittedAtHeight', 'finalizeAtHeight'] as const

/**
 * Reads Settlement's L1 state through the node's `embedded.settlement` RPC.
 * Before the Settlement spork activates every list is empty and a missing
 * record is null, so callers do not branch on the spork.
 */
export class SettlementService extends ChainService {
  private static instance: SettlementService | null = null

  static getInstance(): SettlementService {
    if (!SettlementService.instance) {
      SettlementService.instance = new SettlementService()
    }
    return SettlementService.instance
  }

  private async api(): Promise<SettlementApi> {
    await this.ensureInitialized()
    return explained(this.zenon.embedded.settlement)
  }

  async getDomain(domainId: number): Promise<SettlementDomainInfo | null> {
    return (await this.api()).getDomainInfo(domainId)
  }

  async getDomains(pageIndex = 0, pageSize = DEFAULT_PAGE_SIZE): Promise<SettlementDomainInfoList> {
    return (await this.api()).getAllDomains(pageIndex, pageSize)
  }

  /**
   * The batch Settlement holds, or null. The node's RPC carries a u64
   * as a JSON number, so an id above 2^53 - 1 cannot be asked for, and
   * a reply is refused unless its u64 fields are safe integers and its
   * batchId and domainId are the ones asked for.
   */
  async getBatch(domainId: number, batchId: bigint): Promise<SettlementBatch | null> {
    if (batchId > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new BatchRefusedError("Settlement batch ids above 9007199254740991 cannot be read through the node's RPC")
    }
    const id = Number(batchId)
    const batch = await (await this.api()).getBatch(domainId, id)
    if (batch === null) return null
    for (const field of BATCH_U64_FIELDS) {
      if (!Number.isSafeInteger(batch[field])) {
        throw new BatchRefusedError(`The node's record of batch ${id} carries a ${field} that is not a safe integer`)
      }
    }
    if (batch.batchId !== id) throw new BatchRefusedError(`The node answered batch ${batch.batchId} for batch ${id}`)
    if (batch.domainId !== domainId) {
      throw new BatchRefusedError(`The node answered domain ${batch.domainId} for domain ${domainId}`)
    }
    return batch
  }

  /** Newest first. */
  async getBatches(
    domainId: number,
    pageIndex = 0,
    pageSize = DEFAULT_PAGE_SIZE
  ): Promise<SettlementBatchList> {
    return (await this.api()).getBatches(domainId, pageIndex, pageSize)
  }

  /** The caller's chunked-input record for `payloadHash`, or null. An expired record not yet swept has `isExpired` true. */
  async getChunkedInputRecord(
    domainId: number,
    caller: string,
    payloadHash: Hash
  ): Promise<SettlementChunkedInputRecord | null> {
    return (await this.api()).getChunkedInputRecord(domainId, Address.parse(caller), payloadHash)
  }

  async getChunkedInputRecords(
    domainId: number,
    caller: string,
    pageIndex = 0,
    pageSize = DEFAULT_PAGE_SIZE
  ): Promise<SettlementChunkedInputRecordList> {
    return (await this.api()).getChunkedInputRecordsByCaller(
      domainId,
      Address.parse(caller),
      pageIndex,
      pageSize
    )
  }

  async getPauseState(): Promise<SettlementPauseInfo> {
    return (await this.api()).getPauseState()
  }

  /** Null before the first `SetPeripheryConfig`. */
  async getPeripheryConfig(): Promise<SettlementPeripheryConfig | null> {
    return (await this.api()).getPeripheryConfig()
  }

  async getExecutorSet(): Promise<SettlementExecutorList> {
    return (await this.api()).getExecutorSet()
  }

  async getFeeInfo(): Promise<SettlementFeeInfo> {
    return (await this.api()).getFeeInfo()
  }

  async getAssetInfo(domainId: number, assetId: Hash): Promise<SettlementAssetInfo | null> {
    return (await this.api()).getAssetInfo(domainId, assetId)
  }

  async getReleaseQueue(
    domainId: number,
    pageIndex = 0,
    pageSize = DEFAULT_PAGE_SIZE
  ): Promise<SettlementReleaseQueue> {
    return (await this.api()).getReleaseQueue(domainId, pageIndex, pageSize)
  }

  async isOutboxProcessed(outboxId: Hash): Promise<boolean> {
    return (await this.api()).isOutboxProcessed(outboxId)
  }

  async getTimeChallenges(): Promise<SettlementTimeChallengeList> {
    return (await this.api()).getTimeChallengesInfo()
  }

  async getFrontierHeight(): Promise<number> {
    await this.ensureInitialized()
    return (await this.zenon.ledger.getFrontierMomentum()).height
  }
}
