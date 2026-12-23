import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { GatewayError, GatewayVerificationError } from 'zeno-client'
import type { ContractInterface, DomainStatus } from 'zeno-client'
import { altered, call, entryOf, result, settlementOf } from '../../../test/replay-client'
import { useRecordedGateway } from '../../../test/helpers'
import { GatewayService } from '../gateway-service'
import { ContractRegistryService } from '../contract-registry-service'
import { InterfaceResolver, knownInterfaces } from '../interface-resolver'
import { useContract } from './useContract'

const ID = 'c1' + '00'.repeat(31)

function stub() {
  const contractsFor = vi.fn(async (domainId: number) => ({
    domainId,
    features: {},
    interfaceEncodings: [],
    contract: async () => ({ result: { codeHash: null }, verified: true, batchId: 0n }),
  }))
  const service = { configure: () => undefined, client: async () => ({ contracts: contractsFor }), withTagFallback: async (tag: string, read: (t: string) => Promise<unknown>) => ({ value: await read(tag), tag }) }
  vi.spyOn(GatewayService, 'getInstance').mockReturnValue(service as never)
  vi.spyOn(ContractRegistryService, 'getInstance').mockReturnValue({ get: async () => null } as never)
  return contractsFor
}

describe('useContract', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('reads the domain named in the options', async () => {
    const contractsFor = stub()
    const c = useContract(ID, { domainId: 2, domainStatus: ref(null) })
    expect(c.domainId.value).toBe(2)
    await c.load()
    expect(contractsFor).toHaveBeenCalledWith(2)
  })

  it('returns the domainStatus ref it was given', () => {
    stub()
    const status = ref<DomainStatus | null>('INCONSISTENT')
    const c = useContract(ID, { domainId: 1, domainStatus: status })
    expect(c.domainStatus.value).toBe('INCONSISTENT')
    status.value = null
    expect(c.domainStatus.value).toBeNull()
  })

  it('records the error and stops loading when the read fails', async () => {
    const contractsFor = stub()
    contractsFor.mockRejectedValue(new Error('gateway down'))
    const c = useContract(ID, { domainId: 2, domainStatus: ref(null) })
    await c.load()
    expect(c.error.value).toBe('gateway down')
    expect(c.failedCheck.value).toBe(false)
    expect(c.isLoading.value).toBe(false)
  })

  it('keeps the view of the newest load when an earlier load answers last', async () => {
    const OTHER = 'c2' + '00'.repeat(31)
    const slow: { release: () => void } = { release: () => undefined }
    const contract = vi.fn(async (id: string) => {
      if (id === ID) await new Promise<void>((resolve) => (slow.release = resolve))
      return { result: { codeHash: id === ID ? 'old' : 'new' }, verified: true, batchId: 0n }
    })
    const service = {
      configure: () => undefined,
      client: async () => ({ contracts: async () => ({ features: {}, interfaceEncodings: [], contract }) }),
      withTagFallback: async (tag: string, read: (t: string) => Promise<unknown>) => ({ value: await read(tag), tag }),
    }
    vi.spyOn(GatewayService, 'getInstance').mockReturnValue(service as never)
    vi.spyOn(ContractRegistryService, 'getInstance').mockReturnValue({ get: async () => null } as never)
    const id = ref(ID)
    const c = useContract(id, { domainId: 1, domainStatus: ref(null) })
    const first = c.load()
    await vi.waitFor(() => expect(contract).toHaveBeenCalledTimes(1))
    id.value = OTHER
    await c.load()
    expect(c.view.value?.result?.codeHash).toBe('new')
    slow.release()
    await first
    expect(c.view.value?.result?.codeHash).toBe('new')
    expect(c.isLoading.value).toBe(false)
  })

  it('drops the error of an earlier load that fails after a newer one succeeded', async () => {
    const OTHER = 'c2' + '00'.repeat(31)
    const slow: { fail: () => void } = { fail: () => undefined }
    const contract = vi.fn(async (id: string) => {
      if (id === ID) await new Promise<void>((_, reject) => (slow.fail = () => reject(new Error('late failure'))))
      return { result: { codeHash: 'new' }, verified: true, batchId: 0n }
    })
    const service = {
      configure: () => undefined,
      client: async () => ({ contracts: async () => ({ features: {}, interfaceEncodings: [], contract }) }),
      withTagFallback: async (tag: string, read: (t: string) => Promise<unknown>) => ({ value: await read(tag), tag }),
    }
    vi.spyOn(GatewayService, 'getInstance').mockReturnValue(service as never)
    vi.spyOn(ContractRegistryService, 'getInstance').mockReturnValue({ get: async () => null } as never)
    const id = ref(ID)
    const c = useContract(id, { domainId: 1, domainStatus: ref(null) })
    const first = c.load()
    await vi.waitFor(() => expect(contract).toHaveBeenCalledTimes(1))
    id.value = OTHER
    await c.load()
    slow.fail()
    await first
    expect(c.error.value).toBeNull()
    expect(c.view.value?.result?.codeHash).toBe('new')
  })

  describe('over the replayed gateway (Settlement built from the gateway answers)', () => {
    const recordedId = (call('read contract').params as [number, string, { contractId: string }])[2].contractId
    const atTag = (tag: string, edit?: (r: Record<string, any>) => void) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const source = edit ? altered('read contract', edit) : call('read contract')
      return { ...source, params: [...source.params, tag] }
    }
    const batch3 = () => entryOf(result('getBatch latest'))

    it('sets stale, not failedCheck, for a finalized read of a batch Settlement has not finalized', async () => {
      useRecordedGateway([atTag('finalized')], settlementOf({ 3: batch3() }, { nextBatchId: 4 }))
      vi.spyOn(ContractRegistryService, 'getInstance').mockReturnValue({ get: async () => null } as never)
      const c = useContract(recordedId, { domainId: 1, domainStatus: ref(null) })
      c.tag.value = 'finalized'
      await c.load()
      expect(c.stale.value).toBe(true)
      expect(c.failedCheck.value).toBe(false)
      expect(c.error.value).toBeNull()
    })

    it('clears stale on the next successful load and keeps the view while stale', async () => {
      const settlement = settlementOf({ 3: batch3() }, { nextBatchId: 4 })
      useRecordedGateway([atTag('finalized')], settlement)
      vi.spyOn(ContractRegistryService, 'getInstance').mockReturnValue({ get: async () => null } as never)
      const c = useContract(recordedId, { domainId: 1, domainStatus: ref(null) })
      await c.load()
      expect(c.view.value?.check.rootChecked).toBe(true)
      c.tag.value = 'finalized'
      await c.load()
      expect(c.stale.value).toBe(true)
      expect(c.view.value).not.toBeNull()
      c.tag.value = 'latest'
      await c.load()
      expect(c.stale.value).toBe(false)
    })

    it('sets failedCheck for a forged root', async () => {
      useRecordedGateway([atTag('latest', (r) => { r.postStateRoot = '11'.repeat(32) })], settlementOf({ 3: batch3() }, { nextBatchId: 4 }))
      vi.spyOn(ContractRegistryService, 'getInstance').mockReturnValue({ get: async () => null } as never)
      const c = useContract(recordedId, { domainId: 1, domainStatus: ref(null) })
      await c.load()
      expect(c.failedCheck.value).toBe(true)
      expect(c.stale.value).toBe(false)
    })
  })

  describe('interface binding', () => {
    const vault = knownInterfaces()[0] as ContractInterface
    const counter = knownInterfaces()[1] as ContractInterface
    const VERIFIED = { proofs: 3, rootChecked: true, pathsChecked: true }
    const answer = (hash: string, check: object | null = VERIFIED) => ({
      batchId: 4n,
      result: { codeHash: '22'.repeat(32), sourceCodeHash: hash },
      ...(check ? { check } : {}),
    })

    const keepForCode = vi.fn(async () => undefined)

    /** A gateway answering each read from `answers`, last one last. */
    function serve(answers: (() => unknown)[], registered: unknown = null) {
      let n = 0
      const service = {
        getUrl: () => 'http://gw-binding',
        client: async () => ({
          contracts: async () => ({
            features: {},
            interfaceEncodings: [],
            contract: async () => answers[Math.min(n++, answers.length - 1)](),
          }),
        }),
        withTagFallback: async (tag: string, read: (t: string) => Promise<unknown>) => ({ value: await read(tag), tag }),
      }
      vi.spyOn(GatewayService, 'getInstance').mockReturnValue(service as never)
      const setInterface = vi.fn(async (_d: number, _c: string, iface: ContractInterface) => ({ iface }))
      keepForCode.mockClear()
      vi.spyOn(ContractRegistryService, 'getInstance').mockReturnValue({
        get: async () => registered,
        list: async () => [],
        setInterface,
        keepForCode,
        keptInterfaces: async () => [],
      } as never)
      InterfaceResolver.getInstance().clear()
      return setInterface
    }
    const open = () => useContract(ID, { domainId: 1, domainStatus: ref(null) })
    const file = (iface: ContractInterface) => new File([JSON.stringify(iface)], 'iface.json')

    it('uses the built-in interface of a checked code hash and records the hash with the resolver', async () => {
      serve([() => answer(vault.code_hash.toUpperCase())])
      const c = open()
      await c.load()
      expect(c.checkedCodeHash.value).toBe(vault.code_hash)
      expect(c.iface.value).toBe(vault)
      expect(c.ifaceSource.value).toBe('code')
      const { g } = { g: GatewayService.getInstance() }
      const reads = vi.spyOn(g, 'client')
      expect(await InterfaceResolver.getInstance().forContract(1, ID)).toBe(vault)
      expect(reads).not.toHaveBeenCalled()
    })

    it('records the checked hash with the resolver only for a view read at the latest tag', async () => {
      serve([() => answer(vault.code_hash)])
      const observe = vi.spyOn(InterfaceResolver.getInstance(), 'observe')
      const c = open()
      c.tag.value = 'finalized'
      await c.load()
      expect(c.checkedCodeHash.value).toBe(vault.code_hash)
      expect(observe).not.toHaveBeenCalled()
      c.tag.value = 'latest'
      await c.load()
      expect(observe).toHaveBeenCalledWith(1, ID, vault.code_hash, '22'.repeat(32), 4n)
    })

    it('keeps the interface with the CodeHash read beside its code_hash, on a load and on an import', async () => {
      serve([() => answer(vault.code_hash)])
      await open().load()
      expect(keepForCode).toHaveBeenLastCalledWith('22'.repeat(32), vault)

      const saved = { ...counter, methods: [] }
      serve([() => answer(counter.code_hash)], { iface: saved })
      await open().load()
      expect(keepForCode).toHaveBeenLastCalledWith('22'.repeat(32), saved)

      const own = '33'.repeat(32)
      serve([() => answer(own)])
      const c = open()
      await c.load()
      expect(keepForCode).not.toHaveBeenCalled()
      await c.importInterface(file({ ...counter, code_hash: own }))
      expect(keepForCode).toHaveBeenCalledWith('22'.repeat(32), expect.objectContaining({ code_hash: own }))
    })

    it('keeps no interface of a view that is not checked', async () => {
      serve([() => answer(vault.code_hash, { proofs: 3, rootChecked: false, pathsChecked: true })])
      await open().load()
      expect(keepForCode).not.toHaveBeenCalled()
    })

    it('gives no interface and no checked hash for a view whose root was not checked', async () => {
      serve([() => answer(vault.code_hash, { proofs: 3, rootChecked: false, pathsChecked: true })])
      const c = open()
      await c.load()
      expect(c.checkedCodeHash.value).toBeNull()
      expect(c.iface.value).toBeNull()
    })

    it('does not record the hash of an unchecked view with the resolver', async () => {
      serve([() => answer(vault.code_hash, { proofs: 3, rootChecked: false, pathsChecked: true })])
      const c = open()
      await c.load()
      const reads = vi.spyOn(GatewayService.getInstance(), 'client')
      expect(await InterfaceResolver.getInstance().forContract(1, ID)).toBeNull()
      expect(reads).toHaveBeenCalled()
    })

    it('uses a saved interface whose code_hash differs from the checked hash only in letter case', async () => {
      serve([() => answer(counter.code_hash)], { iface: { ...counter, code_hash: counter.code_hash.toUpperCase() } })
      const c = open()
      await c.load()
      expect(c.ifaceSource.value).toBe('saved')
    })

    it('marks a saved interface of another module as stale and uses the interface of the checked code', async () => {
      serve([() => answer(vault.code_hash)], { iface: counter })
      const c = open()
      await c.load()
      expect(c.ifaceSource.value).toBe('stale')
      expect(c.iface.value).toBe(vault)
    })

    it('marks a saved interface as unchecked and uses none while the view is unchecked', async () => {
      serve([() => answer(counter.code_hash, { proofs: 3, rootChecked: false, pathsChecked: true })], { iface: counter })
      const c = open()
      await c.load()
      expect(c.ifaceSource.value).toBe('unchecked')
      expect(c.iface.value).toBeNull()
    })

    it('uses a saved interface of the checked code', async () => {
      serve([() => answer(counter.code_hash)], { iface: counter })
      const c = open()
      await c.load()
      expect(c.ifaceSource.value).toBe('saved')
      expect(c.iface.value).toEqual(counter)
    })

    it('drops the checked hash and the interface after a reload that fails its check', async () => {
      serve([() => answer(vault.code_hash), () => { throw new GatewayVerificationError('zeno_read', 'root') }])
      const c = open()
      await c.load()
      expect(c.iface.value).toBe(vault)
      await c.load()
      expect(c.failedCheck.value).toBe(true)
      expect(c.checkedCodeHash.value).toBeNull()
      expect(c.iface.value).toBeNull()
    })

    describe('a view read at another tag than the selected one', () => {
      it('gives no checked hash and no interface after the tag changes, before any reload', async () => {
        serve([() => answer(counter.code_hash)])
        const c = open()
        c.tag.value = 'finalized'
        await c.load()
        expect(c.iface.value).toBe(counter)
        c.tag.value = 'latest'
        expect(c.checkedCodeHash.value).toBeNull()
        expect(c.iface.value).toBeNull()
      })

      it('keeps the earlier view and gives no interface when the reload at the new tag answers an error', async () => {
        serve([() => answer(counter.code_hash), () => { throw new GatewayError('internal error', -32603, 'zeno_read') }])
        const c = open()
        c.tag.value = 'finalized'
        await c.load()
        const shown = c.view.value
        c.tag.value = 'latest'
        await c.load()
        expect(c.error.value).toBe('internal error')
        expect(c.failedCheck.value).toBe(false)
        expect(c.stale.value).toBe(false)
        expect(c.view.value).toBe(shown)
        expect(c.viewTag.value).toBe('finalized')
        expect(c.iface.value).toBeNull()
      })

      it('counts a pending read answered from the latest tag as read at pending', async () => {
        serve([() => answer(counter.code_hash)])
        vi.spyOn(GatewayService.getInstance(), 'withTagFallback').mockImplementation(
          (async (_tag: string, read: (t: string) => Promise<unknown>) => ({ value: await read('latest'), tag: 'latest' })) as never
        )
        const c = open()
        c.tag.value = 'pending'
        await c.load()
        expect(c.answeredTag.value).toBe('latest')
        expect(c.viewTag.value).toBe('pending')
        expect(c.iface.value).toBe(counter)
      })

      it('gives the interface again when the tag returns to the one the view was read at', async () => {
        serve([() => answer(counter.code_hash)])
        const c = open()
        c.tag.value = 'finalized'
        await c.load()
        c.tag.value = 'latest'
        expect(c.iface.value).toBeNull()
        c.tag.value = 'finalized'
        expect(c.iface.value).toBe(counter)
      })
    })

    it('refuses to import an interface onto an unchecked view and saves nothing', async () => {
      const setInterface = serve([() => answer(counter.code_hash, null)])
      const c = open()
      await c.load()
      await expect(c.importInterface(file(counter))).rejects.toThrow(/has not checked this contract's code hash/)
      expect(setInterface).not.toHaveBeenCalled()
    })

    it('binds an import to the checked hash in lower case', async () => {
      const setInterface = serve([() => answer(counter.code_hash.toUpperCase())])
      const c = open()
      await c.load()
      await c.importInterface(file(counter))
      expect(setInterface).toHaveBeenCalledWith(1, ID, expect.anything(), counter.code_hash)
    })

    it('imports an interface onto the checked code hash', async () => {
      const setInterface = serve([() => answer(counter.code_hash)])
      const c = open()
      await c.load()
      await c.importInterface(file(counter))
      expect(setInterface).toHaveBeenCalledWith(1, ID, expect.anything(), counter.code_hash)
    })
  })
})
