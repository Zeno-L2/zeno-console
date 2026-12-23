import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { AccountBlock, AccountBlockTemplate, Address, Hash, SETTLEMENT_ADDRESS, Zenon } from 'znn-typescript-sdk'
import type { NodeBlock } from './account-service'
import { StubProvider } from './stub-provider'
import { ProviderErrorCode, SendUnconfirmedError, SignerMismatchError, WalletError } from './wallet-provider'
import {
  SEND_TIMING,
  WalletProviderService,
  toWalletBlock,
  toWalletError,
} from './wallet-provider-service'
import type { SendChecks, SendTiming } from './wallet-provider-service'

const rejection = async (promise: Promise<unknown>): Promise<WalletError> => {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(WalletError)
    return error as WalletError
  }
  throw new Error('expected the call to fail')
}

const SIGNER = 'z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f'
const OTHER = 'z1qq6eg8n43g032hanpsfp02qcdmv7zfj3y2lt5d'

const H = 'ab'.repeat(32)
const TIMING: SendTiming = { replyTimeoutMs: 1000, readBackAttempts: 3, readBackIntervalMs: 0 }

const sendTemplate = () =>
  Zenon.getInstance().embedded.settlement.callL2(1, Hash.parse('11'.repeat(32)), 1000n, Uint8Array.of(1, 2, 3))

describe('WalletProviderService', () => {
  let stub: StubProvider
  let service: WalletProviderService
  let checks: SendChecks & {
    nodeChainId: ReturnType<typeof vi.fn>
    frontierBlockHeight: ReturnType<typeof vi.fn>
    blockAt: ReturnType<typeof vi.fn>
    blockByHash: ReturnType<typeof vi.fn>
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  beforeAll(() => {
    Zenon.setChainID(1)
  })

  /** The latest send whose reply names `height`, as a node shows it. */
  const publishedAt = (height: number): NodeBlock | null => {
    const entry = [...stub.sent]
      .reverse()
      .find((sent) => (sent.reply as { height?: unknown } | undefined)?.height === height)
    const reply = entry?.reply as { hash?: string } | undefined
    if (!entry || !reply?.hash) return null
    const block = entry.block as Omit<NodeBlock, 'hash' | 'height' | 'address'>
    return { ...block, hash: reply.hash, height, address: SIGNER }
  }

  const setup = (timing: SendTiming = TIMING) => {
    stub = new StubProvider()
    checks = {
      nodeChainId: vi.fn(async () => 1),
      frontierBlockHeight: vi.fn(async () => 0),
      blockAt: vi.fn(async (_address: string, height: number) => publishedAt(height)),
      blockByHash: vi.fn(async () => null),
    }
    service = new WalletProviderService(() => stub, checks, timing)
  }

  const sendCalls = () => stub.calls.filter((c) => c.method === 'sendAccountBlock')

  describe('requests', () => {
    it('connects and reads the accounts, chain id and node url', async () => {
      setup()
      expect(await service.connect()).toBe(stub.results.connect)
      expect(await service.getAccounts()).toEqual(stub.results.getAccounts)
      expect(await service.getChainId()).toBe(1)
      expect(await service.getNodeUrl()).toBe('ws://localhost:35998')
      expect(stub.calls.map((c) => c.method)).toEqual(['connect', 'getAccounts', 'getChainId', 'getNodeUrl'])
    })

    it('reports an unavailable wallet', async () => {
      const none = new WalletProviderService(() => undefined)
      expect(none.isAvailable()).toBe(false)
      const error = await rejection(none.connect())
      expect(error.kind).toBe('unavailable')
      expect(error.code).toBe(ProviderErrorCode.WalletUnavailable)
    })

    it('maps a user rejection (4001)', async () => {
      setup()
      stub.failures.connect = { code: 4001, message: 'User rejected the request.' }
      const error = await rejection(service.connect())
      expect(error.kind).toBe('rejected')
      expect(error.message).toBe('The request was rejected in the wallet.')
    })

    it('maps not connected (4100)', async () => {
      setup()
      stub.failures.getAccounts = { code: 4100, message: 'Not connected.' }
      expect((await rejection(service.getAccounts())).kind).toBe('notConnected')
    })

    it('maps the pending request cap (-32005)', async () => {
      setup()
      stub.failures.sendAccountBlock = { code: -32005, message: 'Too many requests.' }
      const error = await rejection(service.send(sendTemplate(), SIGNER))
      expect(error.kind).toBe('tooManyRequests')
      expect(error.code).toBe(-32005)
    })

    it("keeps the wallet's detail for a failed send (-32603) and invalid params (-32602)", async () => {
      setup()
      stub.failures.sendAccountBlock = { code: -32603, message: 'Node refused the block.' }
      const sent = await rejection(service.send(sendTemplate(), SIGNER))
      expect(sent.kind).toBe('sendFailed')
      expect(sent.message).toContain('Node refused the block.')
      stub.failures.sendAccountBlock = { code: -32602, message: 'Block data must be base64.' }
      const invalid = await rejection(service.send(sendTemplate(), SIGNER))
      expect(invalid.kind).toBe('invalidParams')
      expect(invalid.message).toContain('Block data must be base64.')
    })

    it('maps an unknown code and an error without one', () => {
      expect(toWalletError({ code: 9999, message: 'odd' }).kind).toBe('unknown')
      const plain = toWalletError(new Error('socket closed'))
      expect(plain.kind).toBe('unknown')
      expect(plain.message).toBe('socket closed')
    })
  })

  describe('send', () => {
    it('asks the wallet to publish a block converted from the template', async () => {
      setup()
      const result = await service.send(sendTemplate(), SIGNER)
      expect(result).toEqual({ hash: 'ab'.repeat(32), address: SIGNER, height: 1 })
      const block = sendCalls()[0].args[0] as ReturnType<typeof toWalletBlock>
      expect(block.blockType).toBe(2)
      expect(block.toAddress).toBe(SETTLEMENT_ADDRESS.toString())
      expect(block.amount).toBe('0')
      expect(Buffer.from(block.data, 'base64').length).toBeGreaterThan(4)
    })

    it('asks its caller once more right before the wallet, and does not ask the wallet when that throws', async () => {
      setup()
      let frontier: () => void = () => undefined
      checks.frontierBlockHeight.mockImplementationOnce(() => new Promise((resolve) => (frontier = () => resolve(0))))
      const check = vi.fn(() => {
        throw new Error('changed')
      })
      const sent = service.send(sendTemplate(), SIGNER, check).catch((err: Error) => err.message)
      await vi.waitFor(() => expect(checks.frontierBlockHeight).toHaveBeenCalled())
      expect(check).not.toHaveBeenCalled()
      frontier()
      expect(await sent).toBe('changed')
      expect(sendCalls()).toHaveLength(0)
      // The next send is not held up by it.
      await service.send(sendTemplate(), SIGNER, () => undefined)
      expect(sendCalls()).toHaveLength(1)
    })

    it('rejects a block that is not a send', () => {
      expect(() => toWalletBlock(AccountBlockTemplate.receive(Hash.parse('22'.repeat(32))))).toThrow(WalletError)
    })

    it('sends one request at a time, in order', async () => {
      setup()
      stub.gateSends = true
      const first = service.send(sendTemplate(), SIGNER)
      const second = service.send(sendTemplate(), SIGNER)
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(sendCalls()).toHaveLength(1)

      stub.sendGates[0]()
      await first
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(sendCalls()).toHaveLength(2)
      stub.sendGates[1]()
      await second
    })

    it('starts the next send after one fails', async () => {
      setup()
      stub.failures.sendAccountBlock = { code: 4001, message: 'rejected' }
      await rejection(service.send(sendTemplate(), SIGNER))
      delete stub.failures.sendAccountBlock
      expect(await service.send(sendTemplate(), SIGNER)).toEqual({ hash: 'ab'.repeat(32), address: SIGNER, height: 1 })
    })

    it('rejects a reply signed by another account and still runs the next send', async () => {
      setup()
      stub.results.sendAccountBlock = { hash: 'cd'.repeat(32), address: OTHER }
      const error = (await rejection(service.send(sendTemplate(), SIGNER))) as SignerMismatchError
      expect(error).toBeInstanceOf(SignerMismatchError)
      expect(error.kind).toBe('wrongSigner')
      expect(error.sendHash).toBe('cd'.repeat(32))
      expect(error.signer).toBe(OTHER)
      expect(error.message).toContain(OTHER)
      expect(error.message).toContain(SIGNER)
      expect(error.message).toContain('cd'.repeat(32))
      stub.results.sendAccountBlock = { hash: 'ef'.repeat(32), address: SIGNER, height: 2 }
      expect(await service.send(sendTemplate(), SIGNER)).toEqual({
        hash: 'ef'.repeat(32),
        address: SIGNER,
        height: 2,
      })
    })

    it('rejects a reply that names no account', async () => {
      setup()
      stub.results.sendAccountBlock = { hash: 'cd'.repeat(32) }
      const error = (await rejection(service.send(sendTemplate(), SIGNER))) as SignerMismatchError
      expect(error).toBeInstanceOf(SignerMismatchError)
      expect(error.signer).toBeNull()
      expect(error.sendHash).toBe('cd'.repeat(32))
      expect(error.message).toContain('without reporting which account signed it')
    })

    it.each([
      ['a number', 7],
      ['null', null],
      ['an object', {}],
    ])('rejects a reply whose address is %s as one that names no account', async (_label, address) => {
      setup()
      stub.results.sendAccountBlock = { hash: 'cd'.repeat(32), address }
      const error = (await rejection(service.send(sendTemplate(), SIGNER))) as SignerMismatchError
      expect(error).toBeInstanceOf(SignerMismatchError)
      expect(error.signer).toBeNull()
    })

    it.each([
      ['null', null],
      ['a string', 'ok'],
      ['undefined', undefined],
    ])('rejects a reply that is %s with no hash to report', async (_label, reply) => {
      setup()
      stub.results.sendAccountBlock = reply
      const error = (await rejection(service.send(sendTemplate(), SIGNER))) as SignerMismatchError
      expect(error).toBeInstanceOf(SignerMismatchError)
      expect(error.sendHash).toBe('')
      expect(error.signer).toBeNull()
      expect(error.message).not.toContain('()')
    })

    it('rejects an address that differs from the signer only in letter case', async () => {
      setup()
      stub.results.sendAccountBlock = { hash: 'cd'.repeat(32), address: SIGNER.toUpperCase() }
      const error = (await rejection(service.send(sendTemplate(), SIGNER))) as SignerMismatchError
      expect(error.signer).toBe(SIGNER.toUpperCase())
    })

    it('keeps queued sends in order when the first in flight reports another signer', async () => {
      setup()
      stub.gateSends = true
      stub.results.sendAccountBlock = { hash: '01'.repeat(32), address: OTHER }
      const first = service.send(sendTemplate(), SIGNER)
      const second = service.send(sendTemplate(), SIGNER)
      const third = service.send(sendTemplate(), SIGNER)
      const settled = [first, second, third].map((p) => p.then(() => 'ok', () => 'rejected'))
      await new Promise((resolve) => setTimeout(resolve, 0))
      stub.results.sendAccountBlock = { hash: '02'.repeat(32), address: SIGNER, height: 2 }
      stub.sendGates[0]()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(sendCalls()).toHaveLength(2)
      stub.results.sendAccountBlock = { hash: '03'.repeat(32), address: SIGNER, height: 3 }
      stub.sendGates[1]()
      await new Promise((resolve) => setTimeout(resolve, 0))
      stub.sendGates[2]()
      expect(await Promise.all(settled)).toEqual(['rejected', 'ok', 'ok'])
      expect(await second).toEqual({ hash: '02'.repeat(32), address: SIGNER, height: 2 })
      expect(await third).toEqual({ hash: '03'.repeat(32), address: SIGNER, height: 3 })
    })

    it('hands the wallet the template exactly, and does so for a send it then rejects', async () => {
      setup()
      const znn = Zenon.getInstance().embedded.settlement
      const template = znn.buyStorage(1, Hash.parse('11'.repeat(32)), 10n, 2000n)
      const expected = toWalletBlock(template)
      expect(expected.amount).toBe('2000')
      await service.send(template, SIGNER)
      expect(sendCalls()[0].args[0]).toEqual(expected)
      stub.results.sendAccountBlock = { hash: 'cd'.repeat(32), address: OTHER }
      await rejection(service.send(template, SIGNER))
      expect(sendCalls()[1].args[0]).toEqual(expected)
      expect(toWalletBlock(template)).toEqual(expected)
    })
  })

  describe('confirming a send on the console\'s node', () => {
    const template = () => sendTemplate()
    const reply = (over: Record<string, unknown> = {}) => ({ hash: H, address: SIGNER, height: 4, ...over })
    const nodeBlock = (over: Partial<NodeBlock> = {}): NodeBlock => ({
      ...toWalletBlock(template()),
      hash: H,
      height: 4,
      address: SIGNER,
      ...over,
    })

    it('resolves with the wallet reply shaped as nom-webwallet returns it, after one round', async () => {
      setup()
      const json = new AccountBlock({
        blockType: 2,
        hash: Hash.parse(H),
        height: 4,
        address: Address.parse(SIGNER),
      }).toJson()
      stub.results.sendAccountBlock = json
      checks.blockAt.mockResolvedValue(nodeBlock())
      expect(await service.send(template(), SIGNER)).toBe(json)
      expect(checks.blockAt).toHaveBeenCalledTimes(1)
      expect(checks.blockAt).toHaveBeenCalledWith(SIGNER, 4)
      expect(checks.blockByHash).toHaveBeenCalledWith(H)
    })

    it('rejects a block the node shows signed by another account, and still runs the next send', async () => {
      setup()
      stub.results.sendAccountBlock = reply()
      checks.blockByHash.mockResolvedValue(nodeBlock({ address: OTHER }))
      const error = (await rejection(service.send(template(), SIGNER))) as SignerMismatchError
      expect(error).toBeInstanceOf(SignerMismatchError)
      expect(error.signer).toBe(OTHER)
      expect(error.sendHash).toBe(H)
      for (const text of [OTHER, SIGNER, H]) expect(error.message).toContain(text)
      checks.blockByHash.mockResolvedValue(null)
      checks.blockAt.mockResolvedValue(nodeBlock())
      await service.send(template(), SIGNER)
      expect(sendCalls()).toHaveLength(2)
    })

    it('fails after exactly the configured rounds when the node never shows the block', async () => {
      setup()
      stub.results.sendAccountBlock = reply()
      checks.blockAt.mockResolvedValue(null)
      const error = await rejection(service.send(template(), SIGNER))
      expect(error).toBeInstanceOf(SendUnconfirmedError)
      expect((error as SendUnconfirmedError).sendHash).toBe(H)
      expect(checks.blockAt).toHaveBeenCalledTimes(TIMING.readBackAttempts)
      expect(checks.blockByHash).toHaveBeenCalledTimes(TIMING.readBackAttempts)
      expect(error.message).toContain("Check your account's latest blocks before you send again.")
    })

    it.each([
      ['the previous identical send', 4],
      ['an earlier height', 3],
    ])('does not count a reply naming %s as sent', async (_label, height) => {
      setup()
      checks.frontierBlockHeight.mockResolvedValue(4)
      stub.results.sendAccountBlock = reply({ height })
      checks.blockAt.mockResolvedValue(nodeBlock())
      checks.blockByHash.mockResolvedValue(nodeBlock())
      const error = (await rejection(service.send(template(), SIGNER))) as SendUnconfirmedError
      expect(error).toBeInstanceOf(SendUnconfirmedError)
      expect(error.sendHash).toBe(H)
      expect(error.message).toContain("Check your account's latest blocks before you send again.")
      expect(checks.frontierBlockHeight).toHaveBeenCalledWith(SIGNER)
      expect(checks.blockAt).not.toHaveBeenCalled()
    })

    it('stops a send before the prompt when the account\'s latest block cannot be read', async () => {
      setup()
      checks.frontierBlockHeight.mockRejectedValue(new Error('down'))
      const error = await rejection(service.send(template(), SIGNER))
      expect(error.message).toContain("could not read the account's latest block")
      expect(sendCalls()).toHaveLength(0)
    })

    it('does not count a reply that pairs an earlier send\'s hash with a height above the frontier', async () => {
      setup()
      checks.frontierBlockHeight.mockResolvedValue(4)
      stub.results.sendAccountBlock = reply({ height: 5 })
      checks.blockAt.mockResolvedValue(null)
      checks.blockByHash.mockResolvedValue(nodeBlock({ height: 4 }))
      const error = (await rejection(service.send(template(), SIGNER))) as SendUnconfirmedError
      expect(error).toBeInstanceOf(SendUnconfirmedError)
      expect(error.sendHash).toBe(H)
      expect(error.message).toContain("Check your account's latest blocks before you send again.")
    })

    it('does not count a block the node holds at the reply height when its own height is at or below the frontier', async () => {
      setup()
      checks.frontierBlockHeight.mockResolvedValue(4)
      stub.results.sendAccountBlock = reply({ height: 5 })
      checks.blockAt.mockResolvedValue(nodeBlock({ height: 4 }))
      const error = await rejection(service.send(template(), SIGNER))
      expect(error).toBeInstanceOf(SendUnconfirmedError)
      expect(error.message).toContain('height 4')
    })

    it('counts a reply above the frontier as sent', async () => {
      setup()
      checks.frontierBlockHeight.mockResolvedValue(3)
      stub.results.sendAccountBlock = reply()
      checks.blockAt.mockResolvedValue(nodeBlock())
      await service.send(template(), SIGNER)
    })

    it('keeps reading after a miss and after a read that throws', async () => {
      setup()
      stub.results.sendAccountBlock = reply()
      checks.blockAt.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('down')).mockResolvedValue(nodeBlock())
      await service.send(template(), SIGNER)
      expect(checks.blockAt).toHaveBeenCalledTimes(3)
    })

    it('resolves when only the hash read finds the block', async () => {
      setup()
      stub.results.sendAccountBlock = reply()
      checks.blockAt.mockResolvedValue(null)
      checks.blockByHash.mockResolvedValueOnce(null).mockResolvedValue(nodeBlock())
      await service.send(template(), SIGNER)
      expect(checks.blockByHash).toHaveBeenCalledTimes(2)
    })

    it('fails when the node holds another block at the reply height', async () => {
      setup()
      stub.results.sendAccountBlock = reply()
      checks.blockAt.mockResolvedValue(nodeBlock({ hash: 'cd'.repeat(32) }))
      const error = await rejection(service.send(template(), SIGNER))
      expect(error).toBeInstanceOf(SendUnconfirmedError)
      for (const text of ['cd'.repeat(32), 'height 4', H]) expect(error.message).toContain(text)
      expect(checks.blockAt).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['amount', { amount: '1' }],
      ['data', { data: 'AQID' }],
      ['recipient', { toAddress: OTHER }],
      ['token', { tokenStandard: 'zts1qsrxxxxxxxxxxxxxmrhjll' }],
    ])('fails when the node shows other %s than the console asked for', async (_label, over) => {
      setup()
      stub.results.sendAccountBlock = reply()
      checks.blockAt.mockResolvedValue(nodeBlock(over))
      const error = await rejection(service.send(template(), SIGNER))
      expect(error).toBeInstanceOf(SendUnconfirmedError)
      expect(error.message).toContain('other contents')
    })

    it.each([
      ['no hash', { address: SIGNER, height: 4 }],
      ['a malformed hash', { hash: 'zz', address: SIGNER, height: 1 }],
      ['no height', { hash: H, address: SIGNER }],
      ['a zero height', { hash: H, address: SIGNER, height: 0 }],
      ['a fractional height', { hash: H, address: SIGNER, height: 1.5 }],
      ['a hash that is a list holding a hash', { hash: [H], address: SIGNER, height: 1 }],
      ['a hash with a character too many', { hash: `${H}a`, address: SIGNER, height: 1 }],
      ['a hash with a character in front', { hash: `a${H}`, address: SIGNER, height: 1 }],
    ])('rejects a reply with %s and reads nothing back', async (_label, result) => {
      setup()
      stub.results.sendAccountBlock = result
      const error = (await rejection(service.send(template(), SIGNER))) as SendUnconfirmedError
      expect(error).toBeInstanceOf(SendUnconfirmedError)
      expect(error.sendHash).toBe('')
      expect(error.message).toContain('did not return the hash and height')
      expect(checks.blockAt).not.toHaveBeenCalled()
      expect(checks.blockByHash).not.toHaveBeenCalled()
    })

    it('accepts a hash in capitals and matches it to the node block in lower case', async () => {
      setup()
      stub.results.sendAccountBlock = reply({ hash: H.toUpperCase() })
      checks.blockAt.mockResolvedValue(nodeBlock())
      await service.send(template(), SIGNER)
      expect(checks.blockAt).toHaveBeenCalledTimes(1)
    })

    it('leaves no timer running after a reply or a wallet failure', async () => {
      vi.useFakeTimers()
      setup()
      stub.results.sendAccountBlock = reply()
      checks.blockAt.mockResolvedValue(nodeBlock())
      await service.send(template(), SIGNER)
      expect(vi.getTimerCount()).toBe(0)
      stub.failures.sendAccountBlock = { code: ProviderErrorCode.UserRejected, message: 'no' }
      expect((await rejection(service.send(template(), SIGNER))).kind).toBe('rejected')
      expect(vi.getTimerCount()).toBe(0)
    })

    it('reads the node every 2 seconds for 60 seconds by default, then gives up', async () => {
      vi.useFakeTimers()
      setup(SEND_TIMING)
      stub.results.sendAccountBlock = reply()
      checks.blockAt.mockResolvedValue(null)
      const settled = service.send(template(), SIGNER).then(() => null, (e: unknown) => e as WalletError)
      let outcome: WalletError | null | undefined
      void settled.then((value) => {
        outcome = value
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(checks.blockAt).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_999)
      expect(checks.blockAt).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(checks.blockAt).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(57_999)
      expect(checks.blockAt).toHaveBeenCalledTimes(30)
      expect(outcome).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(checks.blockAt).toHaveBeenCalledTimes(31)
      expect(outcome).toBeInstanceOf(SendUnconfirmedError)
      expect(outcome?.message).toContain('60 seconds')
    })

    it('stops waiting for a silent wallet after 15 minutes by default', async () => {
      vi.useFakeTimers()
      setup(SEND_TIMING)
      stub.gateSends = true
      let outcome: WalletError | null | undefined
      void service
        .send(template(), SIGNER)
        .then(() => null, (e: unknown) => e as WalletError)
        .then((value) => {
          outcome = value
        })
      await vi.advanceTimersByTimeAsync(899_999)
      expect(outcome).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(outcome?.kind).toBe('timeout')
      expect(outcome?.message).toContain('15 minutes')
    })

    it('stops a send while the wallet and the node are on different chains', async () => {
      setup()
      stub.results.getChainId = 3
      const error = await rejection(service.send(template(), SIGNER))
      expect(error.kind).toBe('wrongChain')
      expect(error.message).toContain('chain 3')
      expect(error.message).toContain('chain 1')
      expect(sendCalls()).toHaveLength(0)
    })

    it('stops a send while the node reports no chain', async () => {
      setup()
      checks.nodeChainId.mockResolvedValue(null)
      const none = await rejection(service.send(template(), SIGNER))
      expect(none.kind).toBe('wrongChain')
      expect(none.message).toContain('could not read the chain of its node')
      checks.nodeChainId.mockRejectedValue(new Error('down'))
      const down = await rejection(service.send(template(), SIGNER))
      expect(down.kind).toBe('wrongChain')
      expect(down.message).toContain('could not read the chain of its node')
      expect(sendCalls()).toHaveLength(0)
    })

    it('passes the wallet error when the wallet cannot say its chain', async () => {
      setup()
      stub.failures.getChainId = { code: 4100, message: 'Not connected.' }
      expect((await rejection(service.send(template(), SIGNER))).kind).toBe('notConnected')
      expect(sendCalls()).toHaveLength(0)
    })

    it('times out a silent wallet, releases the queue and ignores the late reply', async () => {
      vi.useFakeTimers()
      setup({ ...TIMING, replyTimeoutMs: 2 * 60_000 })
      stub.gateSends = true
      stub.results.sendAccountBlock = reply({ height: 1 })
      const first = service.send(template(), SIGNER)
      const second = service.send(template(), SIGNER)
      const firstSettled = first.then(() => null, (e: unknown) => e as WalletError)
      await vi.advanceTimersByTimeAsync(0)
      stub.results.sendAccountBlock = reply({ hash: 'cd'.repeat(32), height: 2 })
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      const error = await firstSettled
      expect(error?.kind).toBe('timeout')
      expect(error?.message).toContain('2 minutes')
      expect(sendCalls()).toHaveLength(2)
      stub.sendGates[0]()
      stub.sendGates[1]()
      expect(await second).toEqual(reply({ hash: 'cd'.repeat(32), height: 2 }))
    })

    it('waits 15 minutes for the wallet by default', () => {
      expect(SEND_TIMING.replyTimeoutMs).toBe(900_000)
    })
  })

  describe('network check', () => {
    it('finds no mismatch for the same chain id and node host', async () => {
      setup()
      expect(await service.checkNetwork({ chainId: 1, nodeUrl: 'http://localhost:35997' })).toEqual({
        chainMismatch: false,
        nodeMismatch: false,
      })
    })

    it('flags a different chain id and a different node host', async () => {
      setup()
      stub.results.getChainId = 3
      stub.results.getNodeUrl = 'wss://node.example:35998'
      expect(await service.checkNetwork({ chainId: 1, nodeUrl: 'ws://localhost:35998' })).toEqual({
        chainMismatch: true,
        nodeMismatch: true,
      })
    })
  })

  describe('events', () => {
    it('delivers provider events and stops after unsubscribe', () => {
      setup()
      const seen: unknown[] = []
      const stop = service.subscribe({ accountsChanged: (d) => seen.push(d), chainChanged: (d) => seen.push(d) })
      stub.emit('accountsChanged', ['a'])
      stub.emit('chainChanged', 2)
      stub.emit('nodeChanged', 'x')
      expect(seen).toEqual([['a'], 2])
      stop()
      stub.emit('accountsChanged', ['b'])
      expect(seen).toHaveLength(2)
      expect(stub.listenerCount('accountsChanged')).toBe(0)
    })
  })
})
