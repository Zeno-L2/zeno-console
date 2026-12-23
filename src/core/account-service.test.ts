import { beforeAll, describe, expect, it, vi } from 'vitest'
import { AccountBlock, Address, Hash, TokenStandard, Zenon } from 'znn-typescript-sdk'
import type { AccountBlockTemplate } from 'znn-typescript-sdk'
import { AccountService } from './account-service'
import { toWalletBlock } from './wallet-provider-service'

const SIGNER = 'z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f'
const H = 'ab'.repeat(32)

const sendTemplate = () =>
  Zenon.getInstance().embedded.settlement.callL2(1, Hash.parse('11'.repeat(32)), 1000n, Uint8Array.of(1, 2, 3))

/** The block a node holds for `template`, signed by SIGNER. */
const nodeBlock = (template: AccountBlockTemplate) =>
  new AccountBlock({
    blockType: 2,
    hash: Hash.parse(H),
    height: 4,
    address: Address.parse(SIGNER),
    toAddress: template.toAddress,
    tokenStandard: template.tokenStandard,
    amount: 123456789012345678901n,
    data: template.data,
  })

const serviceOver = (ledger: Record<string, unknown>) =>
  new AccountService({ getZenon: () => ({ ledger }) as never, ensureInitialized: async () => undefined })

describe('AccountService node reads of a send', () => {
  beforeAll(() => {
    Zenon.setChainID(1)
  })

  it('reads the block at a height as the contents the wallet is asked to sign', async () => {
    const template = sendTemplate()
    const getAccountBlocksByHeight = vi.fn(async () => ({ list: [nodeBlock(template)], count: 1, more: false }))
    const block = await serviceOver({ getAccountBlocksByHeight }).getBlockAt(SIGNER, 4)
    const asked = toWalletBlock(template)
    expect(block).toEqual({
      hash: H,
      height: 4,
      address: SIGNER,
      toAddress: asked.toAddress,
      tokenStandard: asked.tokenStandard,
      amount: '123456789012345678901',
      data: asked.data,
    })
    const [address, height, count] = getAccountBlocksByHeight.mock.calls[0] as unknown as [Address, number, number]
    expect([address.toString(), height, count]).toEqual([SIGNER, 4, 1])
  })

  it('gives null when the account chain is shorter than the height', async () => {
    const getAccountBlocksByHeight = vi.fn(async () => ({ list: [], count: 0, more: false }))
    expect(await serviceOver({ getAccountBlocksByHeight }).getBlockAt(SIGNER, 9)).toBeNull()
  })

  it('reads a block by hash as the contents the wallet is asked to sign', async () => {
    const template = sendTemplate()
    const getAccountBlockByHash = vi.fn(async () => nodeBlock(template))
    const block = await serviceOver({ getAccountBlockByHash }).getBlockByHash(H)
    expect(block).toMatchObject({ hash: H, height: 4, address: SIGNER, amount: '123456789012345678901', data: toWalletBlock(template).data })
    expect((getAccountBlockByHash.mock.calls[0] as unknown as [Hash])[0].toString()).toBe(H)
  })

  it('gives null for a hash the node does not know', async () => {
    expect(await serviceOver({ getAccountBlockByHash: async () => null }).getBlockByHash(H)).toBeNull()
  })

  it('reads the height of the frontier account block, zero for an empty chain', async () => {
    const getFrontierAccountBlock = vi.fn(async () => nodeBlock(sendTemplate()))
    expect(await serviceOver({ getFrontierAccountBlock }).getFrontierBlockHeight(SIGNER)).toBe(4)
    expect(await serviceOver({ getFrontierAccountBlock: async () => null }).getFrontierBlockHeight(SIGNER)).toBe(0)
  })

  it('reads the chain identifier of the frontier momentum', async () => {
    expect(await serviceOver({ getFrontierMomentum: async () => ({ chainIdentifier: 3 }) }).getNodeChainId()).toBe(3)
  })

  it('gives null when the frontier momentum carries no numeric chain identifier', async () => {
    const none = serviceOver({ getFrontierMomentum: async () => ({ chainIdentifier: undefined }) })
    expect(await none.getNodeChainId()).toBeNull()
    const text = serviceOver({ getFrontierMomentum: async () => ({ chainIdentifier: '3' }) })
    expect(await text.getNodeChainId()).toBeNull()
  })
})

describe('AccountService token reads', () => {
  const ZTS = 'zts1znnxxxxxxxxxxxxx9z4ulx'
  const OTHER = TokenStandard.fromCore(Buffer.from('00112233445566778899', 'hex')).toString()

  const serviceWith = (token: object | null) => {
    const getByZts = vi.fn(async () => token)
    const service = new AccountService({
      getZenon: () => ({ embedded: { token: { getByZts } } }) as never,
      ensureInitialized: async () => undefined,
    })
    return { service, getByZts }
  }

  it('gives the symbol and the decimals of a token, and null for one the node does not know', async () => {
    const { service, getByZts } = serviceWith({ name: 'Test', symbol: 'TEST', decimals: 6, owner: SIGNER })
    expect(await service.getToken(OTHER)).toEqual({ symbol: 'TEST', decimals: 6 })
    expect(await service.getTokenDecimals(OTHER)).toBe(6)
    expect(String((getByZts.mock.calls[0] as unknown[])[0])).toBe(OTHER)
    const unknown = serviceWith(null).service
    expect(await unknown.getToken(OTHER)).toBeNull()
    expect(await unknown.getTokenDecimals(OTHER)).toBeNull()
  })

  it('gives the decimals of ZNN without asking the node', async () => {
    const { service, getByZts } = serviceWith(null)
    expect(await service.getTokenDecimals(ZTS)).toBe(8)
    expect(getByZts).not.toHaveBeenCalled()
  })
})
