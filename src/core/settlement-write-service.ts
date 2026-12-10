import { Address, Hash, TokenStandard, ZNN_ZTS, settlement } from 'znn-typescript-sdk'
import type { AccountBlockTemplate, RegisterDomainParams } from 'znn-typescript-sdk'
import { WASM_DEPLOYER, encodeTransferOwnershipCall } from 'zeno-client'
import { ZenonService } from './zenon-service'
import type { IZenonService } from './chain-service'

/**
 * Builds the unsigned Settlement sends the console asks the wallet to sign.
 * It never fetches a price: fees are arguments, as the SDK's builders take
 * them, so a builder stays synchronous and a stale price is the caller's
 * to refresh.
 */
export class SettlementWriteService {
  private static instance: SettlementWriteService | null = null

  constructor(private readonly zenonService: IZenonService = ZenonService.getInstance()) {}

  static getInstance(): SettlementWriteService {
    if (!SettlementWriteService.instance) {
      SettlementWriteService.instance = new SettlementWriteService()
    }
    return SettlementWriteService.instance
  }

  private get api() {
    return this.zenonService.getZenon().embedded.settlement
  }

  /** Splits a WASM_DEPLOYER payload into chunk sends and prices it. */
  planChunkedInput(
    payload: Uint8Array,
    znnPerByteOfPayload: bigint,
    availablePlasma: number
  ): settlement.ChunkedInputPlan {
    return settlement.planChunkedInput(payload, { znnPerByteOfPayload }, availablePlasma)
  }

  start(
    domainId: number,
    plan: settlement.ChunkedInputPlan,
    plasmaLimit: bigint
  ): AccountBlockTemplate {
    return this.api.chunkedInputStart(
      domainId,
      WASM_DEPLOYER,
      plasmaLimit,
      plan.payloadHash,
      plan.totalSize,
      plan.chunkCount
    )
  }

  chunk(domainId: number, plan: settlement.ChunkedInputPlan, index: number): AccountBlockTemplate {
    const chunk = plan.chunks[index]
    if (!chunk) throw new Error(`the plan has no chunk ${index}`)
    return this.api.chunkedInputChunk(domainId, plan.payloadHash, chunk.index, chunk.chunkHash, chunk.data)
  }

  finalize(domainId: number, plan: settlement.ChunkedInputPlan): AccountBlockTemplate {
    return this.api.chunkedInputFinalize(domainId, plan.payloadHash, plan.fee)
  }

  /** A `CallL2` with an optional ZTS deposit. */
  callL2(
    domainId: number,
    contractId: Hash,
    plasmaLimit: bigint,
    payload: Uint8Array,
    deposit?: { token: TokenStandard; amount: bigint }
  ): AccountBlockTemplate {
    return this.api.callL2(domainId, contractId, plasmaLimit, payload, deposit?.token ?? ZNN_ZTS, deposit?.amount ?? 0n)
  }

  /** A ZTS deposit to a contract with no payload. */
  deposit(domainId: number, contractId: Hash, plasmaLimit: bigint, token: TokenStandard, amount: bigint): AccountBlockTemplate {
    return this.api.deposit(domainId, contractId, plasmaLimit, token, amount)
  }

  /** Buys `bytes` of storage. The fee is `bytes * znnPerByteOfState`. */
  buyStorage(domainId: number, contractId: Hash, bytes: bigint, znnPerByteOfState: bigint): AccountBlockTemplate {
    return this.api.buyStorage(domainId, contractId, bytes, bytes * znnPerByteOfState)
  }

  /** A TRANSFER_OWNERSHIP call to WASM_DEPLOYER. The zero address as `newOwner` renounces ownership. */
  transferOwnership(domainId: number, contractId: Hash, newOwner: Address): AccountBlockTemplate {
    return this.api.callL2(domainId, WASM_DEPLOYER, 0n, encodeTransferOwnershipCall(contractId, newOwner))
  }

  /** Relays one withdrawal message of an accepted batch. Anyone may send it. */
  relayMessage(domainId: number, batchId: bigint, message: Uint8Array, inclusionProof: Uint8Array): AccountBlockTemplate {
    return this.api.relayMessage(domainId, batchId, message, inclusionProof)
  }

  /** Releases the withdrawals whose delay has passed. Anyone may send it. */
  releaseWithdrawals(domainId: number): AccountBlockTemplate {
    return this.api.releaseWithdrawals(domainId)
  }

  // --- Administrator methods ---

  registerDomain(params: RegisterDomainParams): AccountBlockTemplate {
    return this.api.registerDomain(params)
  }

  setDomainConfig(domainId: number, withdrawalDelay: bigint, runtimeUpgradeDelay: bigint): AccountBlockTemplate {
    return this.api.setDomainConfig(domainId, withdrawalDelay, runtimeUpgradeDelay)
  }

  setAssetConfig(domainId: number, assetId: Hash, maxBatchWithdrawal: bigint): AccountBlockTemplate {
    return this.api.setAssetConfig(domainId, assetId, maxBatchWithdrawal)
  }

  setApprovedDAModes(domainId: number, modes: number[]): AccountBlockTemplate {
    return this.api.setApprovedDAModes(domainId, modes)
  }

  pause(domainId: number, isGlobal: boolean, scope: number, active: boolean): AccountBlockTemplate {
    return this.api.pause(domainId, isGlobal, scope, active)
  }

  setPeripheryConfig(
    znnPerByteOfPayload: bigint,
    znnPerByteOfState: bigint,
    fallbackDelay: bigint
  ): AccountBlockTemplate {
    return this.api.setPeripheryConfig(znnPerByteOfPayload, znnPerByteOfState, fallbackDelay)
  }
}
