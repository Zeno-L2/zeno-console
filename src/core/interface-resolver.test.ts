import { afterEach, describe, expect, it, vi } from 'vitest'
import { keepLoadedInterface } from './loaded-interfaces'
import type { ContractInterface } from 'zeno-client'
import { ContractRegistryService } from './contract-registry-service'
import type { GatewayService } from './gateway-service'
import { CODE_HASH_TTL_MS, InterfaceResolver, knownInterfaces } from './interface-resolver'

class MemoryStorage {
  data = new Map<string, unknown>()
  async get<T>(key: string) {
    return (this.data.has(key) ? structuredClone(this.data.get(key)) : null) as T | null
  }
  async set<T>(key: string, value: T) {
    this.data.set(key, structuredClone(value))
  }
  async remove(key: string) {
    this.data.delete(key)
  }
}

const A = 'aa'.repeat(32)
const B = 'bb'.repeat(32)
const C = 'cc'.repeat(32)
const HASH = '11'.repeat(32)
// The vault, the first reference interface and the one with events.
const vault = knownInterfaces()[0] as ContractInterface

// A saved interface must parse, so the tests save the vault's under another code hash.
const iface = (codeHash: string): ContractInterface => ({ ...vault, code_hash: codeHash })

/** A root-checked answer. */
const checked = (result: object) => ({ result, check: { proofs: 1, rootChecked: true, pathsChecked: true } })

/** An answer whose root Settlement did not confirm. */
const unchecked = (result: object) => ({
  unverified: { result },
  check: { proofs: 1, rootChecked: false, pathsChecked: true },
})

function gateway(hashes: Record<string, string | Error>, uncheckedIds: string[] = []) {
  const contract = vi.fn(async (id: string) => {
    const h = hashes[id]
    if (h instanceof Error) throw h
    if (uncheckedIds.includes(id)) return unchecked({ sourceCodeHash: h?.toUpperCase() })
    return checked({ sourceCodeHash: h?.toUpperCase() })
  })
  const g = {
    getUrl: () => 'http://gw',
    client: async () => ({ contracts: async () => ({ contract }) }),
  } as unknown as GatewayService
  return { g, contract }
}

const registry = () => new ContractRegistryService(new MemoryStorage(), () => 1)

describe('InterfaceResolver', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('imports without Buffer, which main.ts sets after the imports run', async () => {
    vi.resetModules()
    vi.stubGlobal('Buffer', undefined)
    try {
      await expect(import('./interface-resolver')).resolves.toBeDefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("uses the contract's own saved interface while its code_hash equals the checked code hash", async () => {
    const r = registry()
    await r.add({ contractId: A, domainId: 1, iface: iface(HASH) })
    const { g, contract } = gateway({ [A]: HASH })
    const out = await new InterfaceResolver(r, g).forContracts(1, [A.toUpperCase()])
    expect(out[A]?.code_hash).toBe(HASH)
    expect(contract).toHaveBeenCalledTimes(1)
  })

  it("does not use a saved interface of another module, and gives another contract on that code the built-in", async () => {
    const r = registry()
    await r.add({ contractId: A, domainId: 1, iface: iface(HASH) })
    await r.add({ contractId: B, domainId: 1, iface: { ...vault, code_hash: vault.code_hash } })
    const { g } = gateway({ [A]: C, [B]: vault.code_hash })
    const resolver = new InterfaceResolver(r, g)
    expect((await resolver.forContracts(1, [A]))[A]).toBeUndefined()
    expect((await resolver.forContract(1, B))?.code_hash).toBe(vault.code_hash)
  })

  it('prefers a built-in interface to a saved one with the same code_hash', async () => {
    const r = registry()
    const saved = { ...vault, methods: [] }
    await r.add({ contractId: B, domainId: 1, iface: saved })
    const { g } = gateway({ [A]: vault.code_hash })
    expect(await new InterfaceResolver(r, g).forContract(1, A)).toBe(vault)
  })

  it('finds an interface saved for another contract running the same code', async () => {
    const r = registry()
    await r.add({ contractId: B, domainId: 1, iface: iface(HASH) })
    const { g } = gateway({ [A]: HASH })
    expect((await new InterfaceResolver(r, g).forContract(1, A))?.code_hash).toBe(HASH)
  })

  it('finds an interface loaded for a deploy of the code, though no contract is saved with it', async () => {
    const { g } = gateway({ [A]: HASH, [B]: vault.code_hash })
    await keepLoadedInterface(iface(HASH))
    await keepLoadedInterface({ ...vault, events: [] })
    const found = await new InterfaceResolver(registry(), g).forContracts(1, [A, B])
    localStorage.clear()
    expect(found[A]?.code_hash).toBe(HASH)
    expect(found[B]?.events).toEqual(vault.events)
  })

  it('finds a built-in reference interface by code hash', async () => {
    const { g } = gateway({ [A]: vault.code_hash })
    expect(await new InterfaceResolver(registry(), g).forContract(1, A)).toBe(vault)
  })

  it('gives no interface for a contract whose answer root was not checked, and reads again on the next call', async () => {
    const { g, contract } = gateway({ [A]: vault.code_hash }, [A])
    const resolver = new InterfaceResolver(registry(), g)
    expect(await resolver.forContract(1, A)).toBeNull()
    await resolver.forContract(1, A)
    expect(contract).toHaveBeenCalledTimes(2)
  })

  it('takes a newer checked code hash at once after observe, with no read', async () => {
    const hashes: Record<string, string> = { [A]: vault.code_hash }
    const { g, contract } = gateway(hashes)
    const counter = knownInterfaces()[1] as ContractInterface
    const resolver = new InterfaceResolver(registry(), g)
    expect((await resolver.forContracts(1, [A]))[A]).toBe(vault)
    hashes[A] = counter.code_hash
    resolver.observe(1, A, counter.code_hash)
    expect((await resolver.forContracts(1, [A]))[A]).toBe(counter)
    expect(contract).toHaveBeenCalledTimes(1)
  })

  it('keeps a code hash for 59 seconds and reads it again at 60', async () => {
    vi.useFakeTimers()
    const hashes: Record<string, string> = { [A]: vault.code_hash }
    const { g, contract } = gateway(hashes)
    const counter = knownInterfaces()[1] as ContractInterface
    const resolver = new InterfaceResolver(registry(), g)
    expect((await resolver.forContracts(1, [A]))[A]).toBe(vault)
    hashes[A] = counter.code_hash
    vi.advanceTimersByTime(CODE_HASH_TTL_MS - 1000)
    expect((await resolver.forContracts(1, [A]))[A]).toBe(vault)
    expect(contract).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1000)
    expect((await resolver.forContracts(1, [A]))[A]).toBe(counter)
    expect(contract).toHaveBeenCalledTimes(2)
  })

  it('reuses a code hash for exactly 60 seconds', () => {
    expect(CODE_HASH_TTL_MS).toBe(60_000)
  })

  it('takes an observed hash in capitals and for a contract id in capitals, with no read', async () => {
    const hashes: Record<string, string> = { [A]: vault.code_hash }
    const { g, contract } = gateway(hashes)
    const counter = knownInterfaces()[1] as ContractInterface
    const resolver = new InterfaceResolver(registry(), g)
    resolver.observe(1, A.toUpperCase(), counter.code_hash.toUpperCase())
    expect((await resolver.forContracts(1, [A]))[A]).toBe(counter)
    expect(contract).not.toHaveBeenCalled()
  })

  it('keeps an observed hash when an earlier unchecked read resolves after it', async () => {
    let release: (answer: unknown) => void = () => undefined
    const contract = vi.fn(async () => new Promise((resolve) => (release = resolve)))
    const g = {
      getUrl: () => 'http://gw',
      client: async () => ({ contracts: async () => ({ contract }) }),
    } as unknown as GatewayService
    const counter = knownInterfaces()[1] as ContractInterface
    const resolver = new InterfaceResolver(registry(), g)
    const first = resolver.codeHashOf(1, A)
    await vi.waitFor(() => expect(contract).toHaveBeenCalledTimes(1))
    resolver.observe(1, A, counter.code_hash)
    release(unchecked({ sourceCodeHash: vault.code_hash }))
    expect(await first).toBeNull()
    expect((await resolver.forContracts(1, [A]))[A]).toBe(counter)
    expect(contract).toHaveBeenCalledTimes(1)
  })

  it("does not use a contract's own saved interface while its answer is unchecked", async () => {
    const r = registry()
    await r.add({ contractId: A, domainId: 1, iface: iface(HASH) })
    const { g } = gateway({ [A]: HASH }, [A])
    expect(await new InterfaceResolver(r, g).forContracts(1, [A])).toEqual({})
  })

  it('uses a saved interface whose code_hash differs from the checked hash only in letter case', async () => {
    const r = registry()
    await r.add({ contractId: A, domainId: 1, iface: iface(HASH.replace(/1/g, 'A')) })
    const { g } = gateway({ [A]: HASH.replace(/1/g, 'a') })
    const out = await new InterfaceResolver(r, g).forContracts(1, [A])
    expect(out[A]).toBeDefined()
  })

  it.each([
    ['no proof', { proofs: 0, rootChecked: true, pathsChecked: true }],
    ['proofs for other paths', { proofs: 3, rootChecked: true, pathsChecked: false }],
  ])('gives no interface for an answer with %s even when its root was checked', async (_label, check) => {
    const contract = vi.fn(async () => ({ result: { sourceCodeHash: vault.code_hash }, check }))
    const g = {
      getUrl: () => 'http://gw',
      client: async () => ({ contracts: async () => ({ contract }) }),
    } as unknown as GatewayService
    expect(await new InterfaceResolver(registry(), g).forContract(1, A)).toBeNull()
  })

  it('leaves a contract raw when its code is unknown or cannot be read', async () => {
    const { g, contract } = gateway({ [A]: C, [B]: new Error('down') })
    const resolver = new InterfaceResolver(registry(), g)
    expect(await resolver.forContracts(1, [A, B])).toEqual({})
    // The failed read is not cached, so the next call reads again.
    await resolver.forContract(1, B)
    expect(contract.mock.calls.filter(([id]) => id === B)).toHaveLength(2)
    expect(contract.mock.calls.filter(([id]) => id === A)).toHaveLength(1)
  })

  it('names events from every known interface by topic', async () => {
    const names = await new InterfaceResolver(registry(), gateway({}).g).eventNames()
    for (const event of vault.events) {
      expect(names.get(event.topic.replace(/^0x/, '').toLowerCase())).toBe(event.name)
    }
  })
  it('reads the code hash at latest on every readCodeHash call, with no cache, unlike codeHashOf', async () => {
    const { g, contract } = gateway({ [A]: HASH })
    const resolver = new InterfaceResolver(registry(), g)
    expect(await resolver.readCodeHash(1, A.toUpperCase())).toBe(HASH)
    expect(await resolver.readCodeHash(1, A)).toBe(HASH)
    expect(contract).toHaveBeenCalledTimes(2)
    expect(contract.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      [A, 'latest'],
      [A, 'latest'],
    ])
    await resolver.codeHashOf(1, A)
    await resolver.codeHashOf(1, A)
    expect(contract).toHaveBeenCalledTimes(3)
  })

  it('gives null from readCodeHash when the answer was not checked', async () => {
    const { g } = gateway({ [A]: HASH }, [A])
    expect(await new InterfaceResolver(registry(), g).readCodeHash(1, A)).toBeNull()
  })
})
