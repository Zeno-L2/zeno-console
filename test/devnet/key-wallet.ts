import { AccountBlockTemplate, Address, TokenStandard, Zenon } from 'znn-typescript-sdk'
import type { KeyPair } from 'znn-typescript-sdk'
import { AccountService } from '@/core/account-service'
import { ZenonService } from '@/core/zenon-service'
import type { WalletBlock, ZenonProvider } from '@/core/wallet-provider'

/**
 * A ZenonProvider that signs with a devnet key and publishes through
 * the SDK. It replies with the block's JSON, as nom-webwallet does. Its
 * chain id is the one the console's node reports, and every block it
 * signs carries it.
 */
export class KeyWallet implements ZenonProvider {
  /** The `data` (base64) of each block it published, in order. */
  readonly published: string[] = []

  constructor(
    private readonly keyPair: KeyPair,
    private readonly nodeUrl: string,
    private readonly nodeChain: () => Promise<number | null> = () => AccountService.getInstance().getNodeChainId()
  ) {}

  /**
   * The node's chain id. It also sets the SDK's chain and network id,
   * so the blocks signed next carry it.
   */
  private async chain(): Promise<number> {
    await ZenonService.getInstance().ensureInitialized()
    const id = await this.nodeChain()
    if (id === null) throw new Error('The console\'s node reports no chain identifier.')
    ZenonService.updateNetworkConfig(id, id)
    return id
  }

  async connect(): Promise<string> {
    return this.keyPair.address.toString()
  }

  async disconnect(): Promise<void> {}

  async getAccounts(): Promise<string[]> {
    return [this.keyPair.address.toString()]
  }

  async getChainId(): Promise<number> {
    return this.chain()
  }

  async getNodeUrl(): Promise<string> {
    return this.nodeUrl
  }

  async sendAccountBlock(block: unknown): Promise<unknown> {
    const { toAddress, tokenStandard, amount, data } = block as WalletBlock
    await this.chain()
    const zenon = Zenon.getInstance()
    const template = AccountBlockTemplate.callContract(
      Address.parse(toAddress),
      TokenStandard.parse(tokenStandard),
      BigInt(amount),
      Buffer.from(data, 'base64')
    )
    const prepared = await zenon.prepareBlock(template, this.keyPair)
    await zenon.ledger.publishRawTransaction(prepared)
    this.published.push(data)
    return prepared.toJson()
  }

  // The wallet never changes account, chain or node, so no event fires.
  on: ZenonProvider['on'] = () => undefined

  removeListener: ZenonProvider['removeListener'] = () => undefined
}
