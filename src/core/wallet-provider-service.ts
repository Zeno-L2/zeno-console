import type { AccountBlockTemplate } from 'znn-typescript-sdk'
import { AccountService } from './account-service'
import type { NodeBlock } from './account-service'
import {
  ProviderErrorCode,
  SendUnconfirmedError,
  SignerMismatchError,
  WalletError,
  hostOf,
} from './wallet-provider'
import type {
  NetworkCheck,
  ProviderEventName,
  WalletBlock,
  WalletErrorKind,
  ZenonProvider,
} from './wallet-provider'

const MESSAGES: Record<WalletErrorKind, string> = {
  unavailable: 'No wallet was found in this browser. Install the NoM web wallet and reload.',
  rejected: 'The request was rejected in the wallet.',
  notConnected: 'The wallet is not connected to this site. Connect it first.',
  tooManyRequests: 'The wallet has too many pending requests. Approve or reject them, then try again.',
  invalidParams: 'The wallet refused the request as invalid.',
  sendFailed: 'The wallet could not publish the transaction.',
  wrongSigner: 'The wallet signed this send with another account.',
  wrongChain: "The wallet is on another chain than the console's node.",
  timeout: 'The wallet did not answer in time.',
  unconfirmed: 'The console could not confirm the send on its node.',
  unknown: 'The wallet returned an error.',
}

const KIND_BY_CODE: Record<number, WalletErrorKind> = {
  [ProviderErrorCode.UserRejected]: 'rejected',
  [ProviderErrorCode.NotConnected]: 'notConnected',
  [ProviderErrorCode.WalletUnavailable]: 'unavailable',
  [ProviderErrorCode.InvalidParams]: 'invalidParams',
  [ProviderErrorCode.SendFailed]: 'sendFailed',
  [ProviderErrorCode.TooManyRequests]: 'tooManyRequests',
}

/** Maps a provider rejection to a `WalletError`. An error without a code passes through the `unknown` kind. */
export function toWalletError(error: unknown): WalletError {
  if (error instanceof WalletError) return error
  const code = (error as { code?: unknown } | null)?.code
  const detail = (error as { message?: unknown } | null)?.message
  if (typeof code === 'number') {
    const kind = KIND_BY_CODE[code] ?? 'unknown'
    const base = MESSAGES[kind]
    const text = kind === 'sendFailed' || kind === 'invalidParams' || kind === 'unknown'
      ? `${base} ${typeof detail === 'string' ? detail : ''}`.trim()
      : base
    return new WalletError(text, kind, code)
  }
  return new WalletError(error instanceof Error ? error.message : MESSAGES.unknown, 'unknown')
}

/** Converts an SDK send template to the block JSON the wallet accepts. */
export function toWalletBlock(template: AccountBlockTemplate): WalletBlock {
  if (template.blockType !== 2) {
    throw new WalletError('Only send blocks can be requested from the wallet.', 'invalidParams')
  }
  return {
    blockType: 2,
    toAddress: template.toAddress.toString(),
    tokenStandard: template.tokenStandard.toString(),
    amount: String(template.amount),
    data: Buffer.from(template.data).toString('base64'),
  }
}

/** What the adapter reads from the console's node around a send. */
export interface SendChecks {
  nodeChainId(): Promise<number | null>
  frontierBlockHeight(address: string): Promise<number>
  blockAt(address: string, height: number): Promise<NodeBlock | null>
  blockByHash(hash: string): Promise<NodeBlock | null>
}

export interface SendTiming {
  /** How long a send waits for the wallet's reply. */
  replyTimeoutMs: number
  /** How many rounds the console reads the published block. */
  readBackAttempts: number
  /** The pause before each read after the first. */
  readBackIntervalMs: number
}

// The reply timeout exceeds the wallet's approval idle time (5 minutes)
// plus its send budget (6 minutes), since a send without plasma can
// spend minutes on proof of work. The read-back spans 60 seconds, six
// momentums.
export const SEND_TIMING: SendTiming = {
  replyTimeoutMs: 900_000,
  readBackAttempts: 31,
  readBackIntervalMs: 2_000,
}

const liveSendChecks: SendChecks = {
  nodeChainId: () => AccountService.getInstance().getNodeChainId(),
  frontierBlockHeight: (address) => AccountService.getInstance().getFrontierBlockHeight(address),
  blockAt: (address, height) => AccountService.getInstance().getBlockAt(address, height),
  blockByHash: (hash) => AccountService.getInstance().getBlockByHash(hash),
}

const HASH_PATTERN = /^[0-9a-f]{64}$/i

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** The value of `read`, or null when it throws. */
async function orNull<T>(read: () => Promise<T | null>): Promise<T | null> {
  try {
    return await read()
  } catch {
    return null
  }
}

/**
 * The adapter over `window.zenon`. It wraps the requests, maps the error
 * codes, and sends strictly one request at a time, because the wallet caps
 * pending requests at five and each send's account-block height follows the
 * previous one.
 */
export class WalletProviderService {
  private static instance: WalletProviderService | null = null
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly getProvider: () => ZenonProvider | undefined = () => window.zenon,
    private readonly checks: SendChecks = liveSendChecks,
    private readonly timing: SendTiming = SEND_TIMING
  ) {}

  static getInstance(): WalletProviderService {
    if (!WalletProviderService.instance) {
      WalletProviderService.instance = new WalletProviderService()
    }
    return WalletProviderService.instance
  }

  isAvailable(): boolean {
    return this.getProvider() !== undefined
  }

  private provider(): ZenonProvider {
    const provider = this.getProvider()
    if (!provider) throw new WalletError(MESSAGES.unavailable, 'unavailable', ProviderErrorCode.WalletUnavailable)
    return provider
  }

  private async request<T>(run: (provider: ZenonProvider) => Promise<T>): Promise<T> {
    try {
      return await run(this.provider())
    } catch (error) {
      throw toWalletError(error)
    }
  }

  /** Prompts the user. Resolves with the primary account's address. */
  connect(): Promise<string> {
    return this.request((p) => p.connect())
  }

  disconnect(): Promise<void> {
    return this.request((p) => p.disconnect())
  }

  /** The accounts this site may use. Empty when the wallet is not connected. */
  getAccounts(): Promise<string[]> {
    return this.request((p) => p.getAccounts())
  }

  getChainId(): Promise<number> {
    return this.request((p) => p.getChainId())
  }

  getNodeUrl(): Promise<string> {
    return this.request((p) => p.getNodeUrl())
  }

  /** Stops a send when the wallet and the node are on other chains. */
  private async checkChain(): Promise<void> {
    const [wallet, node] = await Promise.all([
      this.getChainId(),
      orNull(() => this.checks.nodeChainId()),
    ])
    if (node === null) {
      throw new WalletError(
        'The console could not read the chain of its node, so it sends nothing. Check the node connection, then send again.',
        'wrongChain'
      )
    }
    if (wallet !== node) {
      throw new WalletError(
        `The wallet is on chain ${wallet} and the console's node on chain ${node}, so the console sends nothing. Switch the wallet to chain ${node}, then send again.`,
        'wrongChain'
      )
    }
  }

  /** Requests the send; gives up after the reply timeout. */
  private requestWithinTimeout(block: WalletBlock): Promise<unknown> {
    const { replyTimeoutMs } = this.timing
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new WalletError(
            `The wallet did not answer within ${Math.ceil(replyTimeoutMs / 60000)} minutes, so the console stopped waiting. The wallet may still publish this send: check your account's sends before you send again.`,
            'timeout'
          )
        )
      }, replyTimeoutMs)
      this.request((p) => p.sendAccountBlock(block)).then(
        (reply) => {
          clearTimeout(timer)
          resolve(reply)
        },
        (error) => {
          clearTimeout(timer)
          reject(error)
        }
      )
    })
  }

  /**
   * Reads the published block from the console's node until it shows
   * as asked for. Throws when it shows differently or not at all.
   */
  private async readBack(
    block: WalletBlock,
    signer: string,
    hash: string,
    height: number,
    frontier: number
  ): Promise<void> {
    const { readBackAttempts, readBackIntervalMs } = this.timing
    for (let round = 0; round < readBackAttempts; round++) {
      if (round > 0) await sleep(readBackIntervalMs)
      const [atHeight, byHash] = await Promise.all([
        orNull(() => this.checks.blockAt(signer, height)),
        orNull(() => this.checks.blockByHash(hash)),
      ])
      if (byHash && byHash.address !== signer) {
        throw new SignerMismatchError(
          `Your node shows the send ${hash} signed by ${byHash.address}, though the wallet reported ${signer}. The console does not count it as sent. Switch the wallet to ${signer} and send again.`,
          hash,
          byHash.address
        )
      }
      const found = atHeight && atHeight.hash.toLowerCase() === hash.toLowerCase() ? atHeight : byHash
      if (found) {
        if (found.height <= frontier) {
          throw new SendUnconfirmedError(
            `Your node shows the block ${found.hash} at height ${found.height} of ${signer}'s account chain, which the chain already held before the wallet prompt, so the console does not count this send as sent. Check your account's latest blocks before you send again.`,
            hash
          )
        }
        if (
          found.toAddress !== block.toAddress ||
          found.tokenStandard !== block.tokenStandard ||
          found.amount !== block.amount ||
          found.data !== block.data
        ) {
          throw new SendUnconfirmedError(
            `Your node shows the send ${hash} with other contents than the console asked the wallet to sign, so the console does not count it as sent. Check the send's page before you rely on it.`,
            hash
          )
        }
        return
      }
      if (atHeight) {
        throw new SendUnconfirmedError(
          `Your node holds the block ${atHeight.hash} at height ${height} of ${signer}'s account chain, not ${hash}, so the console does not count this send as sent. Check your account's sends before you send again.`,
          hash
        )
      }
    }
    throw new SendUnconfirmedError(
      `Your node does not show the send ${hash} ${Math.round(((readBackAttempts - 1) * readBackIntervalMs) / 1000)} seconds after the wallet published it, so the console does not count it as sent. Check your account's latest blocks before you send again.`,
      hash
    )
  }

  /**
   * Asks the wallet to sign and publish `template` as `signer`. Calls
   * queue, so a second send starts only after the first one resolved,
   * failed or timed out. Before the prompt the wallet's chain must
   * equal the chain of the console's node. After the reply, the
   * console's node must show the block the reply names, signed by
   * `signer`, above the frontier it had before the prompt, with the
   * contents of `template`. Resolves with the
   * published block as JSON. Throws SignerMismatchError when the reply
   * or the node names another account than `signer`, and
   * SendUnconfirmedError when the reply names no block or the node does
   * not show it as asked for. `check` runs right before the prompt, and
   * what it throws ends the send.
   */
  async send(template: AccountBlockTemplate, signer: string, check?: () => void): Promise<unknown> {
    const block = toWalletBlock(template)
    let frontier = 0
    const sent = this.queue.then(async () => {
      await this.checkChain()
      try {
        frontier = await this.checks.frontierBlockHeight(signer)
      } catch {
        throw new WalletError(
          "The console could not read the account's latest block from its node, so it sends nothing. Check the node connection, then send again.",
          'unknown'
        )
      }
      check?.()
      return this.requestWithinTimeout(block)
    })
    this.queue = sent.catch(() => undefined)
    const reply = await sent
    const { hash, address, height } = (reply ?? {}) as {
      hash?: unknown
      address?: unknown
      height?: unknown
    }
    const sendHash = typeof hash === 'string' ? hash : ''
    const published = sendHash === '' ? '' : ` (${sendHash})`
    if (typeof address !== 'string') {
      throw new SignerMismatchError(
        `The wallet published this send${published} without reporting which account signed it, so the console does not count it as sent. Check the send's page before you rely on it.`,
        sendHash,
        null
      )
    }
    if (address !== signer) {
      throw new SignerMismatchError(
        `The wallet published this send${published} from ${address}, not ${signer}. The console does not count it as sent. Switch the wallet to ${signer} and send again.`,
        sendHash,
        address
      )
    }
    if (
      typeof hash !== 'string' ||
      !HASH_PATTERN.test(hash) ||
      typeof height !== 'number' ||
      !Number.isInteger(height) ||
      height < 1
    ) {
      throw new SendUnconfirmedError(
        "The wallet did not return the hash and height of the published send, so the console cannot check it and does not count it as sent. Check your account's sends before you send again.",
        ''
      )
    }
    if (height <= frontier) {
      throw new SendUnconfirmedError(
        `The wallet reported the send ${hash} at height ${height}, but ${signer}'s account chain already held height ${frontier} before the wallet prompt, so the console does not count it as sent. Check your account's latest blocks before you send again.`,
        hash
      )
    }
    await this.readBack(block, signer, hash, height, frontier)
    return reply
  }

  /** Compares the wallet's chain and node with the app's configuration. */
  async checkNetwork(expected: { chainId: number; nodeUrl: string }): Promise<NetworkCheck> {
    const [chainId, nodeUrl] = await Promise.all([this.getChainId(), this.getNodeUrl()])
    return {
      chainMismatch: chainId !== expected.chainId,
      nodeMismatch: hostOf(nodeUrl) !== hostOf(expected.nodeUrl),
    }
  }

  /** Subscribes to the provider's events. Returns a function that removes the listeners. */
  subscribe(handlers: Partial<Record<ProviderEventName, (data: unknown) => void>>): () => void {
    const provider = this.getProvider()
    if (!provider) return () => undefined
    const entries = Object.entries(handlers) as [ProviderEventName, (data: unknown) => void][]
    for (const [name, handler] of entries) provider.on(name, handler)
    return () => {
      for (const [name, handler] of entries) provider.removeListener(name, handler)
    }
  }
}
