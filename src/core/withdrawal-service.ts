import { settlement } from 'znn-typescript-sdk'
import type { AccountBlockTemplate } from 'znn-typescript-sdk'
import type { GatewayClient } from 'zeno-client'
import { OutboxProofError, WithdrawalReadService, matchSettlementRoot, rebuildOutboxRoot } from './withdrawal-read-service'
import type { OutboxCheck, WithdrawalList, WithdrawalReads } from './withdrawal-read-service'
import { SettlementWriteService } from './settlement-write-service'
import type { WalletProviderService } from './wallet-provider-service'
import { lazyWallet } from './wallet-loader'
import { liveLedger } from './tracker-ledger'
import type { TrackerLedger } from './tx-tracker-service'

const fromHex = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'))

export interface WithdrawalDeps {
  gateway: { client(): Promise<Pick<GatewayClient, 'getOutbox' | 'getOutboxProof'>> }
  reads: WithdrawalReads
  writer: Pick<SettlementWriteService, 'relayMessage' | 'releaseWithdrawals'>
  wallet: Pick<WalletProviderService, 'send'>
  ledger: TrackerLedger
}

/** Raised when a relay or a release is refused before any send. */
export class RelayRefusedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RelayRefusedError'
  }
}

/** Settlement has relaying paused for the domain at the click, and releases with it. */
export class RelayPausedError extends RelayRefusedError {
  constructor(message: string) {
    super(message)
    this.name = 'RelayPausedError'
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

  /** True when relays and releases are paused for the domain, globally or for it alone. */
  relayPaused(domainId: number): Promise<boolean> {
    return this.reader.relayPaused(domainId)
  }

  /**
   * Builds the relay for `outboxId` after checking everything the
   * client can before it spends a send: the proven bytes are the
   * requested message, they belong to `domainId`, the message is a
   * withdrawal Settlement accepts, its proof rebuilds the batch's
   * outbox root, that root is the one Settlement recorded, and the
   * batch is final on Settlement at the node's frontier. Throws
   * `RelayRefusedError` on any failure.
   */
  async prepareRelay(domainId: number, outboxId: string): Promise<{ template: AccountBlockTemplate; batchId: bigint }> {
    let check: OutboxCheck
    try {
      check = await this.reader.checkProof(outboxId)
    } catch (error) {
      if (error instanceof OutboxProofError) throw new RelayRefusedError(error.message)
      throw error
    }
    if (!check.checked) {
      throw new RelayRefusedError(
        "Settlement on your node does not hold this message's batch yet, so the console cannot check its proof. Relay it once the batch is accepted."
      )
    }
    const { proof, raw } = check
    if (proof.domainId !== domainId) {
      throw new RelayRefusedError(`Outbox message ${proof.outboxId} belongs to domain ${proof.domainId}, not domain ${domainId}.`)
    }
    const message = fromHex(raw.message)
    const inclusionProof = fromHex(raw.inclusionProof)

    try {
      settlement.decodeOutboxWithdrawal(message)
    } catch (error) {
      throw new RelayRefusedError(`Settlement would reject this message: ${(error as Error).message}`)
    }

    let finalizeAt: number
    try {
      const rebuilt = rebuildOutboxRoot(raw)
      const entry = await this.deps.reads.getBatch(domainId, proof.batchId)
      matchSettlementRoot(proof.batchId, rebuilt, entry)
      finalizeAt = (entry as { finalizeAtHeight: number }).finalizeAtHeight
    } catch (error) {
      if (error instanceof OutboxProofError) throw new RelayRefusedError(error.message)
      throw error
    }
    if ((await this.deps.reads.getFrontierHeight()) < finalizeAt) {
      throw new RelayRefusedError(
        `Settlement on your node has not finalized batch ${proof.batchId} yet, so it would refuse this relay. Relay it once your node reaches momentum ${finalizeAt}.`
      )
    }

    return {
      template: this.deps.writer.relayMessage(domainId, proof.batchId, message, inclusionProof),
      batchId: proof.batchId,
    }
  }

  /**
   * Relays one withdrawal. Reads the relay pause first and throws
   * `RelayPausedError` while it is in force. Resolves with the
   * published block's hash.
   */
  async relay(domainId: number, outboxId: string, signer: string): Promise<string> {
    if (await this.relayPaused(domainId)) {
      throw new RelayPausedError(
        'Settlement has relaying paused for this domain, so it would refuse this relay. Relay it once the pause ends.'
      )
    }
    const { template } = await this.prepareRelay(domainId, outboxId)
    return hashOf(await this.deps.wallet.send(template, signer))
  }

  /** True once Settlement has received the send at `hash`, whether it accepted or refused it. */
  async received(hash: string): Promise<boolean> {
    return (await this.deps.ledger.getSend(hash))?.received === true
  }

  /** True while Settlement holds a withdrawal of the domain for release. */
  async hasQueued(domainId: number): Promise<boolean> {
    return (await this.deps.reads.getReleaseQueue(domainId, 0, 1)).list.length > 0
  }

  /**
   * The permissionless crank that pays out the oldest queued withdrawals
   * of a domain. Settlement refuses it while relaying is paused and while
   * the queue is empty, so both are read first: it throws
   * `RelayPausedError` or `RelayRefusedError` and sends nothing.
   */
  async release(domainId: number, signer: string): Promise<string> {
    if (await this.relayPaused(domainId)) {
      throw new RelayPausedError(
        'Settlement has relaying paused for this domain, so it would refuse this release. Release the queue once the pause ends.'
      )
    }
    if (!(await this.hasQueued(domainId))) {
      throw new RelayRefusedError('No withdrawal of this domain waits for release, so Settlement would refuse this send.')
    }
    return hashOf(await this.deps.wallet.send(this.deps.writer.releaseWithdrawals(domainId), signer))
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
    ledger: liveLedger(),
  })
}
