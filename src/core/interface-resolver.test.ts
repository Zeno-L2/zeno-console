import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ContractInterface } from 'zeno-client'
import { ContractRegistryService } from './contract-registry-service'
import { TagUnavailableError, WASM_DEPLOYER } from 'zeno-client'
import { GatewayService } from './gateway-service'
import { CODE_HASH_TTL_MS, InterfaceResolver, inputKey, knownInterfaces } from './interface-resolver'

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

  describe('for the code that ran', () => {
    const OLD = 'a1'.repeat(32)
    const NEW = 'b2'.repeat(32)
    const SOURCE_OLD = '11'.repeat(32)
    const SOURCE_NEW = '22'.repeat(32)

    /** One contract, the finalizes that name it, and what the gateway was asked. */
    function chain() {
      const state = {
        now: { sourceCodeHash: SOURCE_NEW, codeHash: NEW },
        finalizes: [] as { index: number; code: string; status?: string }[],
        servesPending: true,
        down: false,
        lists: [] as Record<string, unknown>[],
        /** The finalizes on one page of the gateway's list. */
        pageSize: 100,
        views: 0,
      }
      const service = new GatewayService({ getBatch: async () => null } as never)
      vi.spyOn(service, 'getUrl').mockReturnValue('http://gw')
      vi.spyOn(service, 'client').mockResolvedValue({
        contracts: async () => ({ contract: async () => (state.views++, checked({ ...state.now })) }),
        getInputs: async (filter: Record<string, unknown>) => {
          state.lists.push(filter)
          if (state.down) throw new Error('down')
          if (filter.toBatch === 'pending' && !state.servesPending) throw new TagUnavailableError('not served', -32002)
          const from = Number(filter.cursor ?? 0)
          const next = from + state.pageSize
          return {
            unverified: {
              items: state.finalizes
                .slice(from, next)
                .map((f) => ({ globalInputIndex: BigInt(f.index), sendHash: `send ${f.index}`, receipt: { status: f.status ?? 'SUCCESS' } })),
              nextCursor: next < state.finalizes.length ? String(next) : null,
            },
          }
        },
        getReceipt: async (sendHash: string) => {
          const f = state.finalizes.find((x) => sendHash === `send ${x.index}`)!
          return {
            unverified: {
              receipt: { status: 'SUCCESS', contractId: A, codeHash: f.code, gasUsed: 0n, abortCode: 0 },
              returnData: '00'.repeat(32) + f.code,
              events: [],
              outbox: [],
              input: { kind: 'ChunkedInputFinalize', targetContract: WASM_DEPLOYER.toString() },
            },
          }
        },
      } as never)
      const r = registry()
      return { state, r, resolver: new InterfaceResolver(r, service) }
    }

    it("gives the contract's interface while it still runs that code", async () => {
      const { r, resolver } = chain()
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      expect((await resolver.forContract(1, A, NEW.toUpperCase()))?.code_hash).toBe(SOURCE_NEW)
    })

    it('gives only an interface kept for the code once the contract runs other code', async () => {
      const { r, resolver } = chain()
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      expect(await resolver.forContract(1, A, OLD)).toBeNull()
      await r.keepForCode(OLD, iface(SOURCE_OLD))
      expect((await resolver.forContract(1, A, OLD))?.code_hash).toBe(SOURCE_OLD)
    })

    it('keeps what it gives for the code, so it can be read after an upgrade that replaced it', async () => {
      const { state, r, resolver } = chain()
      state.now = { sourceCodeHash: SOURCE_OLD, codeHash: OLD }
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_OLD) })
      await resolver.forContract(1, A)
      state.now = { sourceCodeHash: SOURCE_NEW, codeHash: NEW }
      await r.setInterface(1, A, iface(SOURCE_NEW), SOURCE_NEW)
      expect((await resolver.forContract(1, A, OLD))?.code_hash).toBe(SOURCE_OLD)
      expect((await resolver.forContract(1, A, NEW))?.code_hash).toBe(SOURCE_NEW)
    })

    it('reads a reused hash again when the receipt names other code, as right after an upgrade', async () => {
      const { state, r, resolver } = chain()
      state.now = { sourceCodeHash: SOURCE_OLD, codeHash: OLD }
      await resolver.codeHashOf(1, A)
      state.now = { sourceCodeHash: SOURCE_NEW, codeHash: NEW }
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      expect((await resolver.forContract(1, A, NEW))?.code_hash).toBe(SOURCE_NEW)
      expect(state.views).toBe(2)
      await resolver.forContract(1, A, NEW)
      expect(state.views).toBe(2)
    })

    it('takes both hashes of an observed view', async () => {
      const { state, r, resolver } = chain()
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      resolver.observe(1, A, SOURCE_NEW, NEW.toUpperCase())
      expect((await resolver.forContract(1, A, NEW))?.code_hash).toBe(SOURCE_NEW)
      expect(state.views).toBe(0)
    })

    it('still gives the interface when the storage is full', async () => {
      const { r, resolver } = chain()
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      vi.spyOn(r, 'keepForCode').mockRejectedValue(new Error('QuotaExceededError'))
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      expect((await resolver.forContract(1, A))?.code_hash).toBe(SOURCE_NEW)
      expect(logged).toHaveBeenCalled()
      logged.mockRestore()
    })

    it('names an input by its contract in any letter case', () => {
      expect(inputKey(A.toUpperCase(), 7n)).toBe(`${A}:7`)
    })

    const inputs = (...indexes: number[]) => indexes.map((i) => ({ contractId: A.toUpperCase(), inputIndex: BigInt(i) }))
    const found = (map: Map<string, ContractInterface | null>, index: number) => {
      const key = inputKey(A, BigInt(index))
      return map.has(key) ? (map.get(key)?.code_hash ?? null) : 'left out'
    }

    it('leaves out the inputs of a contract that kept its code, failed upgrades aside', async () => {
      const { state, resolver } = chain()
      state.finalizes = [{ index: 9, code: OLD, status: 'UNAUTHORIZED' }, { index: 5, code: NEW }]
      expect((await resolver.forInputs(1, inputs(6, 10))).size).toBe(0)
      expect(state.lists).toEqual([{ domainId: 1, contractId: A, inputKind: 8, toBatch: 'pending', limit: 100, cursor: undefined }])
    })

    it('finds an upgrade behind a page of failed ones, and gives none for inputs older than the pages it reads', async () => {
      const { state, r, resolver } = chain()
      const failed = (index: number) => ({ index, code: NEW, status: 'UNAUTHORIZED' })
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      state.pageSize = 2
      state.finalizes = [failed(30), failed(29), failed(28), { index: 20, code: NEW }, { index: 10, code: OLD }]
      const map = await resolver.forInputs(1, inputs(15, 25))
      expect([15, 25].map((i) => found(map, i))).toEqual([null, SOURCE_NEW])
      expect(state.lists).toHaveLength(3)

      resolver.clear()
      state.lists.length = 0
      state.pageSize = 1
      state.finalizes = [failed(34), failed(33), failed(32), failed(31), { index: 20, code: NEW }, { index: 10, code: OLD }]
      const cut = await resolver.forInputs(1, inputs(15, 25))
      expect([15, 25].map((i) => found(cut, i))).toEqual([null, SOURCE_NEW])
      expect(state.lists).toHaveLength(5)
    })

    it('gives each input the interface of the code that was in place at its index', async () => {
      const { state, r, resolver } = chain()
      state.finalizes = [{ index: 5, code: OLD }, { index: 9, code: NEW }]
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      const without = await resolver.forInputs(1, inputs(6, 10))
      expect([6, 10].map((i) => found(without, i))).toEqual([null, SOURCE_NEW])
      await r.keepForCode(OLD, iface(SOURCE_OLD))
      const all = await resolver.forInputs(1, inputs(3, 5, 6, 8, 9, 10, 11))
      expect([3, 5, 6, 8, 9, 10, 11].map((i) => found(all, i))).toEqual([null, null, SOURCE_OLD, SOURCE_OLD, SOURCE_OLD, SOURCE_NEW, SOURCE_NEW])
    })

    it('gives none for the inputs of a contract whose upgrades cannot be read', async () => {
      const { state, r, resolver } = chain()
      state.finalizes = [{ index: 5, code: NEW }]
      state.down = true
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      expect(found(await resolver.forInputs(1, inputs(6)), 6)).toBeNull()
      state.down = false
      expect(found(await resolver.forInputs(1, inputs(6)), 6)).toBe('left out')
    })

    it('reads the upgrades again only for an input newer than the ones it asked for', async () => {
      const { state, resolver } = chain()
      state.finalizes = [{ index: 5, code: OLD }]
      await resolver.forInputs(1, inputs(6, 8))
      await resolver.forInputs(1, inputs(7))
      expect(state.lists).toHaveLength(1)
      state.finalizes.push({ index: 9, code: NEW })
      expect(found(await resolver.forInputs(1, inputs(10)), 10)).toBeNull()
      expect(state.lists).toHaveLength(2)
      resolver.clear()
      await resolver.forInputs(1, inputs(7))
      expect(state.lists).toHaveLength(3)
    })

    it('reads the upgrades of the accepted batches from a gateway without a pending one', async () => {
      const { state, resolver } = chain()
      state.servesPending = false
      await resolver.forInputs(1, inputs(6))
      expect(state.lists.map((f) => f.toBatch)).toEqual(['pending', 'latest'])
    })
  })
})
