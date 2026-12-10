import { afterEach, describe, expect, it, vi } from 'vitest'
import { GatewayClient } from 'zeno-client'
import { Hash } from 'znn-typescript-sdk'
import { GatewayService } from './gateway-service'
import { MissingSendError, NodeReadError } from './tx-tracker-service'

const MARKER = { marker: true }
const KNOWN = 'ab'.repeat(32)

function setup() {
  const fakes: { close: ReturnType<typeof vi.fn> }[] = []
  const options: NonNullable<Parameters<typeof GatewayClient.connect>[1]>[] = []
  vi.spyOn(GatewayClient, 'connect').mockImplementation(async (_url, opts) => {
    options.push(opts ?? {})
    const fake = { close: vi.fn() }
    fakes.push(fake)
    return fake as never
  })
  const down = () => Promise.reject(new Error('node down'))
  const settlement = {
    height: vi.fn(async () => 7),
    batch: vi.fn(async () => null),
    nextBatchId: vi.fn(async () => 3n),
    runtimeKind: vi.fn(async () => 0),
    processedOutbox: vi.fn(async () => true),
  }
  const sends = vi.fn(async (hash: Hash) => {
    if (hash.toString() === 'ee'.repeat(32)) throw new Error('node down')
    return hash.toString() === KNOWN ? (MARKER as never) : null
  })
  const sources = vi.fn(() => ({ settlement, sends }))
  const node = { url: 'ws://node-a' }
  const service = new GatewayService(sources, () => node.url)
  const send = async (index: number, hash: Hash) => {
    const read = options[index].sends
    if (!read) throw new Error('no send source')
    return read(hash)
  }
  return { fakes, options, settlement, sends, sources, service, send, node, down }
}

describe('GatewayService', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('connects with the node sources, built once per new client', async () => {
    const { options, settlement, sends, sources, service } = setup()
    await service.client()
    await service.client()
    expect(sources).toHaveBeenCalledTimes(1)
    expect(options[0].settlement).toBeDefined()
    expect(options[0].sends).toBeDefined()
    await expect(options[0].settlement?.height()).resolves.toBe(7)
    expect(settlement.height).toHaveBeenCalledTimes(1)
    const hash = Hash.parse(KNOWN)
    await options[0].sends?.(hash)
    expect(sends).toHaveBeenCalledWith(hash)
  })

  it('wraps a failed Settlement read of each method in a NodeReadError', async () => {
    const { options, settlement, service, down } = setup()
    await service.client()
    const read = options[0].settlement!
    const outboxId = Hash.parse('cd'.repeat(32))
    settlement.height.mockImplementation(down)
    settlement.batch.mockImplementation(down)
    settlement.nextBatchId.mockImplementation(down)
    settlement.runtimeKind.mockImplementation(down)
    settlement.processedOutbox.mockImplementation(down)
    await expect(read.height()).rejects.toBeInstanceOf(NodeReadError)
    await expect(read.batch(1, 0n, 7)).rejects.toBeInstanceOf(NodeReadError)
    await expect(read.nextBatchId(1, 7)).rejects.toBeInstanceOf(NodeReadError)
    await expect(read.runtimeKind(1, 7)).rejects.toBeInstanceOf(NodeReadError)
    await expect(read.processedOutbox(outboxId, 7)).rejects.toBeInstanceOf(NodeReadError)
  })

  it('returns a send block, throws MissingSendError for none and wraps a failed read', async () => {
    const { service, send } = setup()
    await service.client()
    await expect(send(0, Hash.parse(KNOWN))).resolves.toBe(MARKER)
    await expect(send(0, Hash.parse('cd'.repeat(32)))).rejects.toBeInstanceOf(MissingSendError)
    await expect(send(0, Hash.parse('ee'.repeat(32)))).rejects.toBeInstanceOf(NodeReadError)
  })

  it('returns the unverified head from getHead', async () => {
    const { service } = setup()
    const head = { domainId: 1, status: 'ACTIVE' }
    const client = await service.client()
    ;(client as unknown as { getHead: unknown }).getHead = vi.fn(async () => ({ unverified: head }))
    expect(await service.getHead(1)).toBe(head)
  })

  it('connects again after the node changes and closes the first client', async () => {
    const { fakes, node, service } = setup()
    const first = await service.client()
    expect(await service.client()).toBe(first)
    node.url = 'ws://node-b'
    const second = await service.client()
    expect(second).not.toBe(first)
    expect(fakes).toHaveLength(2)
    await vi.waitFor(() => expect(fakes[0].close).toHaveBeenCalledTimes(1))
    expect(fakes[1].close).not.toHaveBeenCalled()
  })

  it('connects again after the connection reports an error', async () => {
    const { fakes, options, service } = setup()
    const first = await service.client()
    expect(await service.client()).toBe(first)
    expect(fakes).toHaveLength(1)
    options[0].onError?.(new Error('the gateway WebSocket is closed'))
    await vi.waitFor(() => expect(fakes[0].close).toHaveBeenCalledTimes(1))
    expect(await service.client()).toBe(fakes[1])
    expect(fakes).toHaveLength(2)
  })

  it('ignores an error from a connection the URL change already replaced', async () => {
    const { fakes, options, service } = setup()
    await service.client()
    service.configure('http://other.example:1')
    const second = await service.client()
    options[0].onError?.(new Error('the gateway WebSocket is closed'))
    expect(await service.client()).toBe(second)
    expect(fakes).toHaveLength(2)
  })
})
