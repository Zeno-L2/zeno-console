import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ContractInterface } from 'zeno-client'
import { ContractRegistryService } from './contract-registry-service'
import { TagUnavailableError, WASM_DEPLOYER } from 'zeno-client'
import { GatewayService } from './gateway-service'
import { CODE_HASH_TTL_MS, InterfaceResolver, knownInterfaces } from './interface-resolver'
import type { EventRow } from './interface-resolver'
import type { EventItem } from 'zeno-client'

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
const checked = (result: object | null) => ({ result, check: { proofs: 1, rootChecked: true, pathsChecked: true } })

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
    const DEPLOYER = WASM_DEPLOYER.toString()
    /** The parts of a receipt that name the code that ran, and when. */
    const ran = (codeHash: string, batchId = 6n) => ({ codeHash, batchId })

    /** A finalize that names the contract: by default an upgrade that took effect. */
    interface Finalize {
      index: number
      batch: number
      /** What its receipt returns: the code it replaced, or the `code_hash` of a deploy, and the code it put in place. Nothing for a change of owner. */
      returns?: [string, string]
      status?: string
      target?: string
    }
    const deploy: Finalize = { index: 5, batch: 2, returns: [SOURCE_OLD, OLD] }
    const upgrade: Finalize = { index: 9, batch: 4, returns: [OLD, NEW] }

    /** One contract, the finalizes that name it, and what the gateway was asked. */
    function chain() {
      const state = {
        now: { sourceCodeHash: SOURCE_NEW, codeHash: NEW } as { sourceCodeHash: string; codeHash: string } | null,
        /** The batch of `latest`. */
        batch: 6,
        /** The newest batch. */
        pending: 6,
        finalizes: [deploy, upgrade],
        servesPending: true,
        down: false,
        checks: true,
        /** The finalizes on one page of the gateway's list. */
        pageSize: 100,
        lists: [] as Record<string, unknown>[],
        receipts: [] as string[],
        /** The receipts that cannot be read. */
        lost: [] as string[],
        views: 0,
        url: 'http://gw',
      }
      const service = new GatewayService({ getBatch: async () => null } as never)
      vi.spyOn(service, 'getUrl').mockImplementation(() => state.url)
      vi.spyOn(service, 'client').mockResolvedValue({
        contracts: async () => ({
          contract: async () => (state.views++, { ...checked(state.now && { ...state.now }), batchId: BigInt(state.batch) }),
        }),
        getInputs: async (filter: { fromBatch: bigint; toBatch: string; cursor?: string }) => {
          state.lists.push(filter)
          if (state.down) throw new Error('down')
          if (filter.toBatch === 'pending' && !state.servesPending) throw new TagUnavailableError('not served', -32002)
          const all = state.finalizes.filter((f) => BigInt(f.batch) >= filter.fromBatch).sort((a, b) => b.index - a.index)
          const from = Number(filter.cursor ?? 0)
          const next = from + state.pageSize
          return {
            unverified: {
              batchId: BigInt(filter.toBatch === 'pending' ? state.pending : state.batch),
              items: all.slice(from, next).map((f) => ({
                globalInputIndex: BigInt(f.index),
                batchId: BigInt(f.batch),
                sendHash: `send ${f.index}`,
                receipt: { status: f.status ?? 'SUCCESS' },
                input: { kind: 'ChunkedInputFinalize', targetContract: f.target ?? DEPLOYER },
              })),
              nextCursor: next < all.length ? String(next) : null,
            },
          }
        },
        getReceipt: async (sendHash: string) => {
          state.receipts.push(sendHash)
          if (state.lost.includes(sendHash)) throw new Error('not found')
          const f = state.finalizes.find((x) => sendHash === `send ${x.index}`)!
          return {
            unverified: {
              receipt: { status: 'SUCCESS', contractId: A, codeHash: f.returns?.[1], gasUsed: 0n, abortCode: 0 },
              returnData: f.returns?.join('') ?? '',
              events: [],
              outbox: [],
              input: { kind: 'ChunkedInputFinalize', targetContract: DEPLOYER },
            },
          }
        },
        verifyReceipt: async () => state.checks,
      } as never)
      const r = registry()
      return { state, r, resolver: new InterfaceResolver(r, service) }
    }

    it("gives the contract's interface while it still runs that code", async () => {
      const { r, resolver } = chain()
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      expect((await resolver.forContract(1, A, ran(NEW.toUpperCase())))?.code_hash).toBe(SOURCE_NEW)
    })

    it('gives only an interface kept for the code once the contract runs other code', async () => {
      const { r, resolver } = chain()
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      expect(await resolver.forContract(1, A, ran(OLD))).toBeNull()
      await r.keepForCode(OLD, iface(SOURCE_OLD))
      expect((await resolver.forContract(1, A, ran(OLD)))?.code_hash).toBe(SOURCE_OLD)
    })

    it('keeps what it gives for the code, so it can be read after an upgrade that replaced it', async () => {
      const { state, r, resolver } = chain()
      Object.assign(state, { finalizes: [], batch: 3, now: { sourceCodeHash: SOURCE_OLD, codeHash: OLD } })
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_OLD) })
      await resolver.forContract(1, A)
      Object.assign(state, { batch: 6, now: { sourceCodeHash: SOURCE_NEW, codeHash: NEW } })
      await r.setInterface(1, A, iface(SOURCE_NEW), SOURCE_NEW)
      expect((await resolver.forContract(1, A, ran(OLD)))?.code_hash).toBe(SOURCE_OLD)
      expect((await resolver.forContract(1, A, ran(NEW)))?.code_hash).toBe(SOURCE_NEW)
    })

    it('reads a reused hash again when the receipt names other code, as right after an upgrade', async () => {
      const { state, r, resolver } = chain()
      Object.assign(state, { batch: 3, now: { sourceCodeHash: SOURCE_OLD, codeHash: OLD } })
      await resolver.codeHashOf(1, A)
      Object.assign(state, { batch: 6, now: { sourceCodeHash: SOURCE_NEW, codeHash: NEW } })
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      expect((await resolver.forContract(1, A, ran(NEW)))?.code_hash).toBe(SOURCE_NEW)
      expect(state.views).toBe(2)
      await resolver.forContract(1, A, ran(NEW))
      expect(state.views).toBe(2)
    })

    it('asks the gateway for nothing when an interface is kept for the code', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      expect((await resolver.forContract(1, A, ran(OLD, 3n)))?.code_hash).toBe(SOURCE_OLD)
      expect([state.views, state.lists.length, state.receipts.length]).toEqual([0, 0, 0])
      // The contract's own interface for the same module still comes first.
      await r.setInterface(1, A, { ...iface(SOURCE_OLD), errors: [{ code: 1, name: 'Own', fields: [], description: 'Own.' }] }, SOURCE_OLD)
      expect((await resolver.forContract(1, A, ran(OLD, 3n)))?.errors[0].name).toBe('Own')
    })

    it('asks the gateway for nothing when no code ran', async () => {
      const { state, resolver } = chain()
      expect(await resolver.forContract(1, '00'.repeat(32), ran('00'.repeat(32)))).toBeNull()
      expect([state.views, state.lists.length]).toEqual([0, 0])
    })

    it('reads a reused hash again only when it is from before the receipt', async () => {
      const { state, resolver } = chain()
      await resolver.codeHashOf(1, A)
      await resolver.forContract(1, A, ran(OLD, 3n))
      await resolver.forContract(1, A, ran(OLD, 6n))
      expect(state.views).toBe(1)
      await resolver.forContract(1, A, ran('c3'.repeat(32), 7n))
      expect(state.views).toBe(2)
    })

    it('finds one that was kept by its code_hash, before the CodeHash was known', async () => {
      const { r, resolver } = chain()
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_OLD) })
      await resolver.keep(SOURCE_NEW, iface(SOURCE_NEW))
      expect((await resolver.forContract(1, A, ran(NEW)))?.code_hash).toBe(SOURCE_NEW)
      expect((await r.interfaceOfCode(NEW))?.code_hash).toBe(SOURCE_NEW)
    })

    it('takes both hashes of an observed view', async () => {
      const { state, r, resolver } = chain()
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      resolver.observe(1, A, SOURCE_NEW, NEW.toUpperCase())
      expect((await resolver.forContract(1, A, ran(NEW)))?.code_hash).toBe(SOURCE_NEW)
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

    describe('that a contract was deployed with, in a browser that has not met it', () => {
      it('finds its interface by the code_hash the receipt of the deploy names, and keeps it', async () => {
        const { state, r, resolver } = chain()
        await r.add({ contractId: B, domainId: 1, iface: iface(SOURCE_OLD) })
        expect((await resolver.forContract(1, A, ran(OLD)))?.code_hash).toBe(SOURCE_OLD)
        expect(state.receipts).toEqual(['send 5'])
        expect((await r.interfaceOfCode(OLD))?.code_hash).toBe(SOURCE_OLD)
      })

      it('asks once, and gives none for code it was not deployed with', async () => {
        const { state, r, resolver } = chain()
        await r.add({ contractId: B, domainId: 1, iface: iface(SOURCE_OLD) })
        expect(await resolver.forContract(1, A, ran('c3'.repeat(32)))).toBeNull()
        expect(await resolver.forContract(1, A, ran('d4'.repeat(32)))).toBeNull()
        expect([state.lists.length, state.receipts.length]).toEqual([1, 1])
        expect(await r.interfaceOfCode('c3'.repeat(32))).toBeNull()
        resolver.clear()
        await resolver.forContract(1, A, ran('c3'.repeat(32)))
        expect(state.lists).toHaveLength(2)
      })

      it('does not ask for the code the contract runs now', async () => {
        const { state, resolver } = chain()
        expect(await resolver.forContract(1, A, ran(NEW))).toBeNull()
        expect(state.lists).toHaveLength(0)
      })

      it('asks again when the gateway does not list the deploy yet', async () => {
        const { state, r, resolver } = chain()
        await r.add({ contractId: B, domainId: 1, iface: iface(SOURCE_OLD) })
        state.finalizes = []
        await expect(resolver.forContract(1, A, ran(OLD))).rejects.toThrow('The deploy is not listed yet.')
        state.finalizes = [deploy, upgrade]
        expect((await resolver.forContract(1, A, ran(OLD)))?.code_hash).toBe(SOURCE_OLD)
      })

      it('takes nothing from a receipt that is not checked, and asks again', async () => {
        const { state, r, resolver } = chain()
        await r.add({ contractId: B, domainId: 1, iface: iface(SOURCE_OLD) })
        state.checks = false
        await expect(resolver.forContract(1, A, ran(OLD))).rejects.toThrow('The receipt of the deploy is not checked yet.')
        expect(await r.interfaceOfCode(OLD)).toBeNull()
        state.checks = true
        expect((await resolver.forContract(1, A, ran(OLD)))?.code_hash).toBe(SOURCE_OLD)
      })
    })

    /** Events of the contract, as [batch, input index]. */
    const events = (...at: [number, number][]) =>
      at.map(([batch, index]) => ({
        batchId: BigInt(batch), verified: true, contractId: A.toUpperCase(), inputIndex: BigInt(index), eventIndex: 0, topics: [], data: '',
      }))
    /** The interface each event got. */
    const told = async (resolver: InterfaceResolver, of: EventItem[]) => {
      const found = new Map<EventItem, EventRow['iface']>()
      await resolver.forEvents(1, of, (group, iface) => group.forEach((e) => found.set(e, iface)))
      expect(found.size).toBe(of.length)
      return of.map((e) => found.get(e))
    }
    /** The `code_hash` of the interface each event got, null when none is known and undefined when the code cannot be told. */
    const hashes = async (resolver: InterfaceResolver, ...at: [number, number][]) =>
      (await told(resolver, events(...at))).map((iface) => iface && iface.code_hash)
    /** An interface saved for the new code, and one kept for the old. */
    const both = async (r: ContractRegistryService) => {
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      await r.keepForCode(OLD, iface(SOURCE_OLD))
    }

    it('gives each event the interface of the code that was in place at its input', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      // Input 5 is the deploy itself, and input 9 the upgrade.
      expect(await hashes(resolver, [2, 5], [2, 6], [3, 8], [4, 9], [4, 10], [6, 11])).toEqual([
        SOURCE_OLD, SOURCE_OLD, SOURCE_OLD, SOURCE_NEW, SOURCE_NEW, SOURCE_NEW,
      ])
      expect(state.receipts).toEqual(['send 9'])
    })

    it('hands over the events of one code without waiting for the others', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      const [older, newer] = events([3, 7], [5, 12])
      const order: unknown[] = []
      let answer: () => void = () => undefined
      const client = await (resolver as unknown as { gateway: GatewayService }).gateway.client()
      const getReceipt = client.getReceipt.bind(client)
      vi.spyOn(client, 'getReceipt').mockImplementation(async (hash) => {
        await new Promise<void>((resolve) => (answer = resolve))
        return getReceipt(hash)
      })
      const done = resolver.forEvents(1, [older, newer], (group, iface) => order.push([group, iface && iface.code_hash]))
      await vi.waitFor(() => expect(order).toEqual([[[newer], SOURCE_NEW]]))
      answer()
      await done
      expect(order).toEqual([[[newer], SOURCE_NEW], [[older], SOURCE_OLD]])
      expect(state.lists).toHaveLength(1)
    })

    it('tells the codes of a contract that was upgraded twice apart', async () => {
      const { state, r, resolver } = chain()
      const [THIRD, SOURCE_THIRD] = ['c3'.repeat(32), '33'.repeat(32)]
      await r.keepForCode(OLD, iface(SOURCE_OLD))
      await r.keepForCode(NEW, iface(SOURCE_NEW))
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_THIRD) })
      state.finalizes = [deploy, upgrade, { index: 20, batch: 5, returns: [NEW, THIRD] }]
      state.now = { sourceCodeHash: SOURCE_THIRD, codeHash: THIRD }
      expect(await hashes(resolver, [3, 7], [4, 12], [6, 21])).toEqual([SOURCE_OLD, SOURCE_NEW, SOURCE_THIRD])
      // Also while neither upgrade is accepted.
      const other = chain()
      await other.r.keepForCode(OLD, iface(SOURCE_OLD))
      await other.r.keepForCode(NEW, iface(SOURCE_NEW))
      await other.r.keepForCode(THIRD, iface(SOURCE_THIRD))
      Object.assign(other.state, { batch: 3, now: { sourceCodeHash: SOURCE_OLD, codeHash: OLD }, finalizes: state.finalizes })
      expect(await hashes(other.resolver, [3, 7], [4, 12], [6, 21])).toEqual([SOURCE_OLD, SOURCE_NEW, SOURCE_THIRD])
    })

    it("prefers the contract's own interface to another one for the same module", async () => {
      const { r, resolver } = chain()
      const own = { ...iface(SOURCE_NEW), errors: [{ code: 1, name: 'Own', fields: [], description: 'Own.' }] }
      await r.add({ contractId: A, domainId: 1, iface: own })
      await r.add({ contractId: B, domainId: 1, iface: iface(SOURCE_NEW) })
      const nameOf = async () => (await told(resolver, events([5, 12])))[0]?.errors[0].name
      expect(await nameOf()).toBe('Own')
      // Without one, one saved for another contract comes before one that is only kept.
      await r.remove(1, A)
      await r.add({ contractId: B, domainId: 1, iface: { ...own, errors: [{ ...own.errors[0], name: 'Other' }] } })
      expect(await nameOf()).toBe('Other')
    })

    it('says that none is known for an event of old code that nothing was kept for', async () => {
      const { r, resolver } = chain()
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_NEW) })
      expect(await hashes(resolver, [3, 7], [5, 10])).toEqual([null, SOURCE_NEW])
    })

    it('asks only for the changes since the oldest event, and for no receipt when there are none', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      expect(await hashes(resolver, [6, 20], [5, 12])).toEqual([SOURCE_NEW, SOURCE_NEW])
      expect(state.lists).toEqual([{ domainId: 1, contractId: A, inputKind: 8, fromBatch: 5n, toBatch: 'pending', limit: 100, cursor: undefined }])
      expect([state.views, state.receipts.length]).toEqual([1, 0])
      // The upgrade is in the batch of this one, and the code since then is that of the checked view.
      expect(await hashes(resolver, [4, 10])).toEqual([SOURCE_NEW])
      expect(state.receipts).toHaveLength(0)
    })

    it('counts neither an upgrade that failed nor a call sent in chunks as a change', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      state.finalizes = [deploy, upgrade, { index: 14, batch: 5, status: 'UNAUTHORIZED' }, { index: 15, batch: 5, target: A }]
      expect(await hashes(resolver, [5, 12], [6, 20])).toEqual([SOURCE_NEW, SOURCE_NEW])
      expect(state.receipts).toHaveLength(0)
    })

    it('takes a change of owner that was sent in chunks for no change of code', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      state.finalizes = [deploy, { index: 7, batch: 3 }, upgrade, { index: 14, batch: 5 }]
      expect(await hashes(resolver, [2, 6], [3, 8], [4, 10], [6, 20])).toEqual([SOURCE_OLD, SOURCE_OLD, SOURCE_NEW, SOURCE_NEW])
      // Also while its batch is not accepted, after an upgrade in a batch that is not either.
      const other = chain()
      await both(other.r)
      await other.r.keepForCode(NEW, iface(SOURCE_NEW))
      Object.assign(other.state, { batch: 3, now: { sourceCodeHash: SOURCE_OLD, codeHash: OLD }, finalizes: state.finalizes })
      expect(await hashes(other.resolver, [3, 8], [4, 10], [6, 20])).toEqual([SOURCE_OLD, SOURCE_NEW, SOURCE_NEW])
    })

    it('tells the code of a contract whose deploy and first call are not accepted yet', async () => {
      const { state, r, resolver } = chain()
      await r.add({ contractId: B, domainId: 1, iface: iface(SOURCE_OLD) })
      Object.assign(state, { batch: 4, now: null, finalizes: [{ ...deploy, batch: 5 }] })
      expect(await hashes(resolver, [6, 12])).toEqual([SOURCE_OLD])
      // Nor is "nothing found" taken for the last word on a contract the gateway does not list yet.
      const other = chain()
      await other.r.add({ contractId: B, domainId: 1, iface: iface(SOURCE_OLD) })
      Object.assign(other.state, { batch: 4, now: null, finalizes: [] })
      expect(await hashes(other.resolver, [6, 12])).toEqual([undefined])
      other.state.finalizes = [{ ...deploy, batch: 5 }]
      expect(await hashes(other.resolver, [6, 12])).toEqual([SOURCE_OLD])
    })

    it('cannot tell the code while the gateway is behind the events, and asks again', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      // The batch of the event was withdrawn after the list was read, and an upgrade in it with it.
      Object.assign(state, { batch: 3, pending: 3, now: { sourceCodeHash: SOURCE_OLD, codeHash: OLD }, finalizes: [deploy] })
      expect(await hashes(resolver, [4, 10])).toEqual([undefined])
      expect(await hashes(resolver, [4, 10], [3, 7])).toEqual([undefined, undefined])
      Object.assign(state, { pending: 4, finalizes: [deploy, upgrade] })
      await r.keepForCode(NEW, iface(SOURCE_NEW))
      expect(await hashes(resolver, [4, 10])).toEqual([SOURCE_NEW])
    })

    it('does not rely on a batch that is not accepted for longer than one list', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      Object.assign(state, { batch: 3, pending: 4, now: { sourceCodeHash: SOURCE_OLD, codeHash: OLD }, finalizes: [deploy] })
      expect(await hashes(resolver, [4, 10])).toEqual([SOURCE_OLD])
      // Another batch 4 took its place, with the upgrade before this input.
      state.finalizes = [deploy, upgrade]
      await r.keepForCode(NEW, iface(SOURCE_NEW))
      expect(await hashes(resolver, [4, 10])).toEqual([SOURCE_NEW])
      expect(state.lists).toHaveLength(2)
      resolver.observe(1, A, SOURCE_NEW, NEW, 4n)
      await hashes(resolver, [4, 10])
      await hashes(resolver, [4, 10])
      expect(state.lists).toHaveLength(3)
    })

    it('keeps the interface of an event when the contract is upgraded after the event was read', async () => {
      const { state, r, resolver } = chain()
      state.finalizes = [deploy]
      state.now = { sourceCodeHash: SOURCE_OLD, codeHash: OLD }
      state.batch = 3
      await r.add({ contractId: A, domainId: 1, iface: iface(SOURCE_OLD) })
      expect(await hashes(resolver, [3, 7])).toEqual([SOURCE_OLD])

      state.finalizes = [deploy, upgrade]
      state.now = { sourceCodeHash: SOURCE_NEW, codeHash: NEW }
      state.batch = 6
      await r.setInterface(1, A, iface(SOURCE_NEW), SOURCE_NEW)
      resolver.observe(1, A, SOURCE_NEW, NEW, 6n)
      expect(await hashes(resolver, [3, 7])).toEqual([SOURCE_OLD])
      expect(await hashes(resolver, [5, 12], [3, 7])).toEqual([SOURCE_NEW, SOURCE_OLD])
    })

    it('does not take a code hash from before an upgrade for the code of a newer event', async () => {
      const { r, resolver } = chain()
      await both(r)
      resolver.observe(1, A, SOURCE_OLD, OLD, 3n)
      expect(await hashes(resolver, [5, 12])).toEqual([SOURCE_NEW])
    })

    it('tells the code of an event in a batch that is not accepted yet', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      state.batch = 3
      state.now = { sourceCodeHash: SOURCE_OLD, codeHash: OLD }
      // Which interface belongs to the new code is known once the batch is accepted.
      expect(await hashes(resolver, [3, 7], [4, 10], [5, 12])).toEqual([SOURCE_OLD, null, null])
      state.batch = 5
      state.now = { sourceCodeHash: SOURCE_NEW, codeHash: NEW }
      expect(await hashes(resolver, [3, 7], [4, 10], [5, 12])).toEqual([SOURCE_OLD, SOURCE_NEW, SOURCE_NEW])
    })

    it('reads the changes again only for an event outside of what it has read, and each receipt once', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      await hashes(resolver, [3, 7], [5, 12])
      await hashes(resolver, [4, 8])
      expect(state.lists).toHaveLength(1)
      await hashes(resolver, [6, 13], [3, 7])
      expect(state.lists).toHaveLength(2)
      await hashes(resolver, [2, 6])
      expect(state.lists).toHaveLength(3)
      expect(state.receipts).toEqual(['send 9'])
      resolver.clear()
      await hashes(resolver, [2, 6])
      expect([state.lists.length, state.receipts.length]).toEqual([4, 2])
    })

    it('takes nothing that another gateway said', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      await hashes(resolver, [3, 7])
      state.url = 'http://other'
      await hashes(resolver, [3, 7])
      expect([state.views, state.lists.length, state.receipts.length]).toEqual([2, 2, 2])
    })

    it('finds an upgrade behind pages of failed ones', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      state.pageSize = 1
      state.finalizes = [deploy, upgrade, ...[31, 32, 33].map((index) => ({ index, batch: 6, status: 'UNAUTHORIZED' }))]
      expect(await hashes(resolver, [3, 7], [6, 40])).toEqual([SOURCE_OLD, SOURCE_NEW])
      expect(state.lists.map((f) => f.cursor)).toEqual([undefined, '1', '2', '3'])
    })

    it('does not guess when there is more since the event than it reads', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      state.pageSize = 1
      state.finalizes = [deploy, upgrade, ...[31, 32, 33, 34, 35].map((index) => ({ index, batch: 6, status: 'UNAUTHORIZED' }))]
      expect(await hashes(resolver, [3, 7], [6, 40])).toEqual([undefined, undefined])
      expect(state.lists).toHaveLength(5)
      await hashes(resolver, [3, 7])
      expect(state.lists).toHaveLength(5)
    })

    it('says that it cannot tell the code when a read fails, and reads again the next time', async () => {
      const { state, r, resolver } = chain()
      await both(r)
      state.down = true
      expect(await hashes(resolver, [3, 7])).toEqual([undefined])
      state.down = false
      expect(await hashes(resolver, [3, 7])).toEqual([SOURCE_OLD])

      // Only the events before the upgrade need its receipt.
      const other = chain()
      await both(other.r)
      other.state.lost = ['send 9']
      expect(await hashes(other.resolver, [3, 7], [5, 12])).toEqual([undefined, SOURCE_NEW])
      other.state.lost = []
      const read = vi.spyOn(other.r, 'interfaceOfCode').mockRejectedValue(new Error('storage'))
      expect(await hashes(other.resolver, [3, 7], [5, 12])).toEqual([null, SOURCE_NEW])
      read.mockRestore()
    })

    it('reads the changes of the accepted batches from a gateway without a pending one', async () => {
      const { state, resolver } = chain()
      state.servesPending = false
      await hashes(resolver, [3, 7])
      expect(state.lists.map((f) => f.toBatch)).toEqual(['pending', 'latest', 'pending', 'latest'])
    })
  })
})
