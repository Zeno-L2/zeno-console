import { settlement } from 'znn-typescript-sdk'
import type { AccountBlockTemplate } from 'znn-typescript-sdk'
import type { GatewayClient } from 'zeno-client'
import { OutboxProofError, WithdrawalReadService, matchSettlementRoot, rebuildOutboxRoot } from './withdrawal-read-service'
import type { WithdrawalList, WithdrawalReads } from './withdrawal-read-service'
import { SettlementWriteService } from './settlement-write-service'
import type { WalletProviderService } from './wallet-provider-service'
import { lazyWallet } from './wallet-loader'

const fromHex = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'))

export interface WithdrawalDeps {
  gateway: { client(): Promise<Pick<GatewayClient, 'getOutbox' | 'getOutboxProof'>> }
  reads: WithdrawalReads
  writer: Pick<SettlementWriteService, 'relayMessage' | 'releaseWithdrawals'>
  wallet: Pick<WalletProviderService, 'send'>
}

/** Raised when a withdrawal action is refused before any send. */
export class RelayRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RelayRefusedError'
  }
}

/** Lists a domain's withdrawals and relays or releases them. */
export class WithdrawalService {
  private readonly reader: WithdrawalReadService

  constructor(private readonly deps: WithdrawalDeps) {
    this.reader = new WithdrawalReadService({ gateway: deps.gateway, reads: deps.reads })
  }

  /** The domain's L1 withdrawals, or only those addressed to `recipient`, newest first, each with its state, within the bounds. */
  list(domainId: number, recipient?: string): Promise<WithdrawalList> {
    return this.reader.list(domainId, recipient)
  }

  /** True when relay sends are paused for the domain, globally or for it alone. */
  relayPaused(domainId: number): Promise<boolean> {
    return this.reader.relayPaused(domainId)
  }

  /**
   * Builds the relay for `outboxId` after checking everything the client can
   * before it spends a send. The proof must identify the requested withdrawal
   * and match the outbox root of a finalized Settlement batch.
   */
  async prepareRelay(domainId: number, outboxId: string): Promise<{ template: AccountBlockTemplate; batchId: number }> {
    const client = await this.deps.gateway.client()
    const proof = await client.getOutboxProof(outboxId)
    const { domainId: proofDomainId, batchId } = proof
    if (proofDomainId !== domainId) {
      throw new RelayRefusedError('The proof belongs to a different domain.')
    }
    if (!Number.isSafeInteger(batchId) || batchId < 0) {
      throw new RelayRefusedError('The proof has an invalid batch id.')
    }

    const message = fromHex(proof.message)
    let decoded: ReturnType<typeof settlement.decodeOutboxWithdrawal>
    try {
      decoded = settlement.decodeOutboxWithdrawal(message)
    } catch (error) {
      throw new RelayRefusedError(`Settlement would reject this message: ${(error as Error).message}`)
    }
    const proofId = settlement.outboxId(
      domainId,
      BigInt(batchId),
      decoded.inputIndex,
      decoded.outboxIndex
    )
    if (proofId.toString() !== outboxId.toLowerCase()) {
      throw new RelayRefusedError('The proof identifies a different outbox id.')
    }

    const inclusionProof = fromHex(proof.inclusionProof)
    try {
      const rebuilt = rebuildOutboxRoot(proof)
      const batch = await this.deps.reads.getBatch(domainId, batchId)
      matchSettlementRoot(batchId, rebuilt, batch)
      if (batch?.isFinalized !== true) {
        throw new RelayRefusedError(`Settlement has not finalized batch ${batchId}.`)
      }
    } catch (error) {
      if (error instanceof OutboxProofError) throw new RelayRefusedError(error.message)
      throw error
    }

    await this.requireRelayUnpaused(domainId)
    if (await this.deps.reads.isOutboxProcessed(proofId)) {
      throw new RelayRefusedError('Settlement has already registered this withdrawal.')
    }

    return {
      template: this.deps.writer.relayMessage(domainId, batchId, message, inclusionProof),
      batchId,
    }
  }

  /** Relays one withdrawal. Resolves with the published block's hash. */
  async relay(domainId: number, outboxId: string): Promise<string> {
    const { template } = await this.prepareRelay(domainId, outboxId)
    return hashOf(await this.deps.wallet.send(template))
  }

  /** The permissionless crank that pays out the withdrawals whose delay has passed. */
  async release(domainId: number): Promise<string> {
    await this.requireRelayUnpaused(domainId)
    return hashOf(await this.deps.wallet.send(this.deps.writer.releaseWithdrawals(domainId)))
  }

  private async requireRelayUnpaused(domainId: number): Promise<void> {
    if (await this.reader.relayPaused(domainId)) {
      throw new RelayRefusedError('Settlement has paused relays and releases for this domain.')
    }
  }
}

function hashOf(published: unknown): string {
  const hash = (published as { hash?: unknown } | null)?.hash
  return typeof hash === 'string' ? hash : ''
}

export function createWithdrawalService(deps: Pick<WithdrawalDeps, 'gateway' | 'reads'>): WithdrawalService {
  return new WithdrawalService({
    ...deps,
    writer: SettlementWriteService.getInstance(),
    wallet: lazyWallet,
  })
}
