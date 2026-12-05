import { Address, SettlementDeployRecordList } from 'znn-typescript-sdk'
import type { AccountBlock, Hash, SettlementApi } from 'znn-typescript-sdk'
import type {
  SettlementAssetInfo,
  SettlementBatch,
  SettlementBatchList,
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
    return this.zenon.embedded.settlement
  }

  async getDomain(domainId: number): Promise<SettlementDomainInfo | null> {
    return (await this.api()).getDomainInfo(domainId)
  }

  async getDomains(pageIndex = 0, pageSize = DEFAULT_PAGE_SIZE): Promise<SettlementDomainInfoList> {
    return (await this.api()).getAllDomains(pageIndex, pageSize)
  }

  async getBatch(domainId: number, batchId: number): Promise<SettlementBatch | null> {
    return (await this.api()).getBatch(domainId, batchId)
  }

  /** Resolves the latest accepted batch or the end of the contiguous finalized prefix. */
  async getBatchHead(domainId: number, tag: 'latest' | 'finalized'): Promise<number | null> {
    const cursor = (await this.getDomain(domainId))?.inputCursor
    if (!cursor) return null

    const { nextBatchId, recordsSweptThrough } = cursor
    if (
      !Number.isSafeInteger(nextBatchId) ||
      !Number.isSafeInteger(recordsSweptThrough) ||
      recordsSweptThrough < 0 ||
      nextBatchId < recordsSweptThrough
    ) {
      throw new Error('Settlement returned an invalid batch cursor.')
    }
    if (nextBatchId === 0) return null
    if (tag === 'latest') return nextBatchId - 1

    // Swept records establish a finalized prefix. Read the unswept tail from its first
    // batch onward because a delay change can finalize a newer batch before an older one.
    let page: SettlementBatchList | undefined
    let pageIndex = -1
    let id = recordsSweptThrough
    for (; id < nextBatchId; id++) {
      const offset = nextBatchId - id - 1
      const index = Math.floor(offset / DEFAULT_PAGE_SIZE)
      if (index !== pageIndex) {
        page = await this.getBatches(domainId, index)
        if (page.count !== nextBatchId) {
          throw new Error('Settlement’s batch cursor changed during the finality read.')
        }
        pageIndex = index
      }
      const batch = page?.list[offset % DEFAULT_PAGE_SIZE]
      if (batch?.batchId !== id || batch.domainId !== domainId) {
        throw new Error('Settlement omitted a batch from the finality read.')
      }
      if (batch.isFinalized !== true) break
    }
    const current = (await this.getDomain(domainId))?.inputCursor
    if (
      current?.nextBatchId !== nextBatchId ||
      current.recordsSweptThrough !== recordsSweptThrough
    ) {
      throw new Error('Settlement’s batch cursor changed during the finality read.')
    }
    return id === 0 ? null : id - 1
  }

  /** Newest first. */
  async getBatches(
    domainId: number,
    pageIndex = 0,
    pageSize = DEFAULT_PAGE_SIZE
  ): Promise<SettlementBatchList> {
    return (await this.api()).getBatches(domainId, pageIndex, pageSize)
  }

  /** Reads an explicit page, or all of the deployer's records when no page is selected. */
  async getDeployRecords(
    domainId: number,
    deployer: string,
    pageIndex?: number,
    pageSize = DEFAULT_PAGE_SIZE
  ): Promise<SettlementDeployRecordList> {
    const api = await this.api()
    const address = Address.parse(deployer)
    const first = await api.getDeployRecordsByDeployer(domainId, address, pageIndex ?? 0, pageSize)
    if (pageIndex !== undefined || first.list.length === 0 || first.count <= pageSize) return first

    const records = new Map(first.list.map((record) => [record.codeHash.toString(), record]))
    const pages = Math.ceil(first.count / pageSize)
    for (let index = 1; index < pages; index++) {
      const page = await api.getDeployRecordsByDeployer(domainId, address, index, pageSize)
      if (page.list.length === 0) break
      for (const record of page.list) records.set(record.codeHash.toString(), record)
    }
    return new SettlementDeployRecordList(records.size, [...records.values()])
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

  /** The account block with this hash, or null when the node does not know it. */
  async getAccountBlock(hash: Hash): Promise<AccountBlock | null> {
    await this.ensureInitialized()
    return this.zenon.ledger.getAccountBlockByHash(hash)
  }
}
