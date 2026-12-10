import { afterEach, describe, expect, it, vi } from 'vitest'
import { KeyStore, Zenon } from 'znn-typescript-sdk'
import { ZenonService } from '@/core/zenon-service'
import { assetIdOf } from './assets'
import { KeyWallet } from './key-wallet'

const MNEMONIC =
  'abstract affair idle position alien fluid board ordinary exist afraid chapter wood wood guide sun walnut crew perfect place firm poverty model side million'
const ZNN = 'zts1znnxxxxxxxxxxxxx9z4ulx'
const ZNN_ASSET = '00'.repeat(22) + '14e66318c6318c6318c6'

describe('KeyWallet', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    Zenon.setChainID(1)
    Zenon.setNetworkID(1)
  })

  /** A wallet over a stubbed node that reports `chain`. */
  async function signOn(chain: number | null) {
    vi.spyOn(ZenonService, 'getInstance').mockReturnValue({ ensureInitialized: async () => undefined } as never)
    const signed: { chainIdentifier: number }[] = []
    vi.spyOn(Zenon, 'getInstance').mockReturnValue({
      prepareBlock: async (template: { chainIdentifier: number }) => {
        signed.push(template)
        return { toJson: () => ({ hash: 'ab'.repeat(32), height: 1 }) }
      },
      ledger: { publishRawTransaction: async () => undefined },
    } as never)
    const wallet = new KeyWallet(KeyStore.fromMnemonic(MNEMONIC).getKeyPair(8), 'ws://node.test:35998', async () => chain)
    const block = { blockType: 2, toAddress: 'z1qxemdeddedxsettlementxxxxxxxxxxqtmqrx9', tokenStandard: ZNN, amount: '0', data: '' }
    return { wallet, signed, send: () => wallet.sendAccountBlock(block) }
  }

  it('signs for the chain the node reports, not the SDK default', async () => {
    Zenon.setChainID(1)
    const { signed, send } = await signOn(69)
    await send()
    expect(signed).toHaveLength(1)
    expect(signed[0].chainIdentifier).toBe(69)
  })

  it('answers getChainId with the node\'s chain', async () => {
    const { wallet } = await signOn(69)
    expect(await wallet.getChainId()).toBe(69)
  })

  it('refuses to sign when the node reports no chain', async () => {
    const { signed, send } = await signOn(null)
    await expect(send()).rejects.toThrow('reports no chain identifier')
    expect(signed).toHaveLength(0)
  })
})

describe('the withdraw asset id', () => {
  it('is built from the token standard, giving the ZNN asset id', () => {
    expect(assetIdOf(ZNN)).toBe(ZNN_ASSET)
  })
})
