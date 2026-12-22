import { Address, Hash, QSR_ZTS, TokenStandard, ZNN_ZTS } from 'znn-typescript-sdk'
import type { AccountBlock, AccountInfo, PlasmaInfo } from 'znn-typescript-sdk'
import { ChainService } from './chain-service'

/**
 * A send block as the node holds it. `amount` is decimal; `data` is
 * base64.
 */
export interface NodeBlock {
  hash: string
  height: number
  address: string
  toAddress: string
  tokenStandard: string
  amount: string
  data: string
}

/** What a token's amounts are shown with. */
export interface TokenInfo {
  symbol: string
  decimals: number
}

const toNodeBlock = (block: AccountBlock): NodeBlock => ({
  hash: block.hash.toString(),
  height: block.height,
  address: block.address.toString(),
  toAddress: block.toAddress.toString(),
  tokenStandard: block.tokenStandard.toString(),
  amount: block.amount.toString(),
  data: Buffer.from(block.data).toString('base64'),
})

export class AccountService extends ChainService {
  private static instance: AccountService | null = null

  static getInstance(): AccountService {
    if (!AccountService.instance) {
      AccountService.instance = new AccountService()
    }
    return AccountService.instance
  }

  async getAccountInfo(address: string): Promise<AccountInfo | null> {
    await this.ensureInitialized()
    return this.zenon.ledger.getAccountInfoByAddress(Address.parse(address))
  }

  /** The raw balance of `zts` (a `zts1...` string), zero for an unused account. */
  async getBalance(address: string, zts: string = ZNN_ZTS.toString()): Promise<bigint> {
    const info = await this.getAccountInfo(address)
    return info?.balanceInfoMap[zts]?.balance ?? 0n
  }

  async getPlasma(address: string): Promise<PlasmaInfo> {
    await this.ensureInitialized()
    return this.zenon.embedded.plasma.get(Address.parse(address))
  }

  /** The decimals of a token, so a typed amount converts to base units. Null for an unknown token. */
  async getTokenDecimals(zts: string): Promise<number | null> {
    if (zts === ZNN_ZTS.toString() || zts === QSR_ZTS.toString()) return 8
    return (await this.getToken(zts))?.decimals ?? null
  }

  /** The symbol and decimals of a token (a `zts1...` string), or null for an unknown token. */
  async getToken(zts: string): Promise<TokenInfo | null> {
    await this.ensureInitialized()
    const token = await this.zenon.embedded.token.getByZts(TokenStandard.parse(zts))
    return token ? { symbol: token.symbol, decimals: token.decimals } : null
  }

  /** The owner address of a token (a `zts1...` string), or null for an unknown token. */
  async getTokenOwner(zts: string): Promise<string | null> {
    await this.ensureInitialized()
    const token = await this.zenon.embedded.token.getByZts(TokenStandard.parse(zts))
    return token ? token.owner.toString() : null
  }

  /**
   * The chain identifier of the node's frontier momentum, or null when
   * it carries none.
   */
  async getNodeChainId(): Promise<number | null> {
    await this.ensureInitialized()
    const momentum = await this.zenon.ledger.getFrontierMomentum()
    return typeof momentum.chainIdentifier === 'number' ? momentum.chainIdentifier : null
  }

  /** The height of `address`'s frontier block; 0 for an empty chain. */
  async getFrontierBlockHeight(address: string): Promise<number> {
    await this.ensureInitialized()
    const block = await this.zenon.ledger.getFrontierAccountBlock(Address.parse(address))
    return block ? block.height : 0
  }

  /**
   * `address`'s block at account-chain `height`, read from the frontier
   * account store, so a block no momentum includes yet is found; null
   * when the chain is shorter.
   */
  async getBlockAt(address: string, height: number): Promise<NodeBlock | null> {
    await this.ensureInitialized()
    const found = await this.zenon.ledger.getAccountBlocksByHeight(Address.parse(address), height, 1)
    const block = found.list[0]
    return block ? toNodeBlock(block) : null
  }

  /** Block `hash`, once a momentum includes it; null before. */
  async getBlockByHash(hash: string): Promise<NodeBlock | null> {
    await this.ensureInitialized()
    const block = await this.zenon.ledger.getAccountBlockByHash(Hash.parse(hash))
    return block ? toNodeBlock(block) : null
  }
}
