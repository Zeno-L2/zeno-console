import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Address, Hash, SETTLEMENT_ADDRESS, Zenon, settlement } from 'znn-typescript-sdk'
import { WASM_DEPLOYER, encodeDeployCall, encodeUpgradeCall, sha3 } from 'zeno-client'
import { AccountService } from '../account-service'
import { GatewayService } from '../gateway-service'
import { SettlementService } from '../settlement-service'
import { SettlementWriteService } from '../settlement-write-service'
import { DeployService, createDeployService } from '../deploy-service'
import { StubProvider } from '../stub-provider'
import { ZenonService } from '../zenon-service'
import { contractModule } from '../../../test/wasm'
import { DOMAIN_RUNTIME_CONFIG, stubNodeReads } from './call-test-helpers'
import { setDeployService, useDeploy } from './useDeploy'
import { useSettings } from './useSettings'
import { useWalletProvider } from './useWalletProvider'

const ADDRESS = 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp'
const file = (bytes: Uint8Array, name = 'm.wasm') => new File([bytes as BlobPart], name)
const MODULE = contractModule(40_000)
const fixture = (name: string) => readFileSync(join(__dirname, '../../../test/fixtures', name))

const getChunkedInputRecords = vi.fn<(domainId: number, caller: string) => Promise<{ list: unknown[] }>>(async () => ({ list: [] }))

/** What the node returns for the deploy's chunked-input record. */
const chunkRecord = vi.fn<() => unknown>(() => null)

const hashOf = (payload: Uint8Array) => Buffer.from(sha3(payload)).toString('hex')
const ZERO_OWNER = Address.fromCore(Buffer.alloc(20))
const configWith = (maxChunkedPayload: number) =>
  Buffer.from(settlement.encodeRuntimeConfig({
    ...settlement.decodeRuntimeConfig(DOMAIN_RUNTIME_CONFIG),
    maxChunkedPayload,
  }))

/** A checked contract that the test wallet owns and can upgrade. */
const OWNED = {
  result: { codeHash: '44'.repeat(32), sourceCodeHash: '55'.repeat(32), upgradePolicy: 'OWNER_UPGRADEABLE', owner: ADDRESS },
  check: { proofs: 3, rootChecked: true, pathsChecked: true },
}

function mockReads(opts: {
  periphery?: { znnPerByteOfPayload: bigint } | null
  balance?: bigint
  domainStatus?: number
  config?: Buffer
  domain?: null
  /** The account's blocks since the start of a deploy, which Settlement has received. */
  blocks?: () => unknown[]
} = {}) {
  const periphery = 'periphery' in opts ? opts.periphery : { znnPerByteOfPayload: 100n }
  vi.spyOn(SettlementService, 'getInstance').mockReturnValue({
    getPeripheryConfig: async () => periphery,
    getDomain: async () =>
      opts.domain === null
        ? null
        : { status: opts.domainStatus ?? 0, runtimeConfig: opts.config ?? DOMAIN_RUNTIME_CONFIG },
    getChunkedInputRecords: getChunkedInputRecords as never,
    getPauseState: async () => ({ global: null, domains: [] }),
    getFrontierHeight: async () => 100,
    getChunkedInputRecord: async () => chunkRecord(),
  } as unknown as SettlementService)
  vi.spyOn(AccountService, 'getInstance').mockReturnValue(
    Object.assign(Object.create(AccountService.prototype), {
      getPlasma: async () => ({ currentPlasma: 500_000 }),
      getBalance: async () => opts.balance ?? 10n ** 12n,
    })
  )
  vi.spyOn(GatewayService, 'getInstance').mockReturnValue({
    client: async () => ({ contracts: async () => ({ contract: async () => OWNED }) }),
  } as never)
  const ledger = {
    getAccountBlockByHash: async () => ({ height: 1, pairedAccountBlock: {} }),
    getAccountBlocksByHeight: async () => ({ list: opts.blocks?.() ?? [] }),
  }
  vi.spyOn(ZenonService, 'getInstance').mockReturnValue({
    ensureInitialized: async () => undefined,
    getZenon: () => Object.assign(Object.create(Zenon.getInstance()), { ledger }),
  } as never)
}

describe('useDeploy', () => {
  it('takes no module the runtime would refuse, and takes one after it', async () => {
    const d = useDeploy()
    await d.loadModule(file(Uint8Array.from([1, 2, 3])))
    expect(d.loadError.value).toBe('The file is not a WebAssembly module.')
    expect(d.moduleBytes.value).toBeNull()
    await d.loadModule(file(MODULE))
    expect(d.loadError.value).toBeNull()
    expect(d.moduleBytes.value).toEqual(MODULE)
    d.reset()
  })

  beforeEach(async () => {
    Zenon.setChainID(1)
    const stub = new StubProvider()
    stub.results.getAccounts = [ADDRESS]
    window.zenon = stub
    stubNodeReads()
    await useWalletProvider().connect()
    useDeploy().reset()
    useDeploy().configureUpgrade(null)
    setDeployService(null)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    getChunkedInputRecords.mockClear()
    chunkRecord.mockReset()
    chunkRecord.mockReturnValue(null)
    setDeployService(null)
    delete window.zenon
  })

  it('loads a module and reports its hash', async () => {
    const d = useDeploy()
    await d.loadModule(file(MODULE))
    expect(d.loadError.value).toBeNull()
    expect(d.moduleHash.value).toBe(Buffer.from(sha3(MODULE)).toString('hex'))
  })

  it('rejects a module above the size limit', async () => {
    const d = useDeploy()
    await d.loadModule(file(new Uint8Array(256 * 1024 + 1)))
    expect(d.loadError.value).toMatch(/above the 262144 byte limit/)
    expect(d.moduleBytes.value).toBeNull()
  })

  it('rejects an interface file that belongs to another module', async () => {
    const d = useDeploy()
    await d.loadModule(file(MODULE))
    const iface = { interface_version: 1, encoding: 'zeno-selector-v1', code_hash: '00'.repeat(32), methods: [], on_deposit: null, events: [], errors: [], storage: [] }
    await d.loadInterface(file(new TextEncoder().encode(JSON.stringify(iface)), 'm.interface.json'))
    expect(d.interfaceError.value).toMatch(/different module/)
  })

  it('rejects an interface file the domain does not accept', async () => {
    const d = useDeploy()
    d.acceptedEncodings.value = ['other-v1']
    await d.loadModule(file(MODULE))
    const iface = {
      interface_version: 1, encoding: 'zeno-selector-v1', code_hash: Buffer.from(sha3(MODULE)).toString('hex'),
      methods: [], on_deposit: null, events: [], errors: [], storage: [],
    }
    await d.loadInterface(file(new TextEncoder().encode(JSON.stringify(iface))))
    expect(d.interfaceError.value).toMatch(/does not accept the zeno-selector-v1/)
    d.acceptedEncodings.value = null
  })

  it('accepts the reference vault module with its interface file', async () => {
    const d = useDeploy()
    d.acceptedEncodings.value = ['zeno-selector-v1']
    const interfaceJson = fixture('vault.interface.json')
    await d.loadModule(file(fixture('vault.wasm')))
    await d.loadInterface(file(interfaceJson, 'vault.interface.json'))
    expect(d.loadError.value).toBeNull()
    expect(d.interfaceError.value).toBeNull()
    expect(d.moduleHash.value).toBe(JSON.parse(interfaceJson.toString('utf8')).code_hash)
    d.acceptedEncodings.value = null
  })

  it('reports an interface file that is not valid', async () => {
    const d = useDeploy()
    await d.loadModule(file(MODULE))
    await d.loadInterface(file(new TextEncoder().encode('{"interface_version": 3}')))
    expect(d.interfaceError.value).toMatch(/not supported/)
  })

  it('plans the deploy and moves to review with no preflight problem', async () => {
    mockReads()
    const d = useDeploy()
    await d.loadModule(file(MODULE))
    await d.buildPlan(1)
    expect(d.error.value).toBeNull()
    expect(d.plan.value?.chunkCount).toBe(3)
    expect(d.plan.value?.totalSize).toBe(40_064n)
    expect(d.plan.value?.fee).toBe(40_064n * 100n)
    expect(d.plan.value?.payloadHash.toString()).toBe(
      hashOf(encodeDeployCall({ upgradePolicy: settlement.UpgradePolicy.IMMUTABLE, owner: ZERO_OWNER }, MODULE))
    )
    expect(d.availablePlasma.value).toBe(500_000)
    expect(d.problems.value).toEqual([])
    expect(d.step.value).toBe(3)
  })

  it('blocks the review when the periphery price is unset', async () => {
    mockReads({ periphery: null })
    const d = useDeploy()
    await d.loadModule(file(MODULE))
    await d.buildPlan(1)
    expect(d.problems.value.map((p) => p.kind)).toContain('peripheryUnset')
    expect(d.blocked.value).toBe(true)
  })

  it('blocks the review when the account cannot pay the fee', async () => {
    mockReads({ balance: 1n })
    const d = useDeploy()
    await d.loadModule(file(MODULE))
    await d.buildPlan(1)
    expect(d.problems.value.map((p) => p.kind)).toContain('insufficientZnn')
  })

  it('plans an owner-upgradeable deploy for the wallet address when the owner is blank', async () => {
    mockReads()
    const d = useDeploy()
    d.policy.value = 'OWNER_UPGRADEABLE'
    await d.loadModule(file(MODULE))
    await d.buildPlan(1)
    expect(d.plan.value?.payloadHash.toString()).toBe(
      hashOf(encodeDeployCall({ upgradePolicy: settlement.UpgradePolicy.OWNER_UPGRADEABLE, owner: Address.parse(ADDRESS) }, MODULE))
    )
    d.policy.value = 'IMMUTABLE'
  })

  it('plans an upgrade as an upgrade call', async () => {
    mockReads()
    const d = useDeploy()
    d.configureUpgrade('11'.repeat(32))
    await d.loadModule(file(MODULE))
    await d.buildPlan(1)
    expect(d.mode.value).toBe('upgrade')
    expect(d.plan.value?.totalSize).toBe(40_041n)
    expect(d.plan.value?.payloadHash.toString()).toBe(hashOf(encodeUpgradeCall(Hash.parse('11'.repeat(32)), MODULE)))
    expect(d.blocked.value).toBe(false)
  })

  it('has the contract and the module of an upgrade checked, and neither for a deploy', async () => {
    mockReads()
    const preflight = vi.fn(async () => [{ kind: 'sameModule' as const, message: 'x' }])
    setDeployService({ preflight, journal: async () => null } as unknown as DeployService)
    const d = useDeploy()
    d.configureUpgrade('11'.repeat(32))
    await d.loadModule(file(MODULE))
    await d.buildPlan(1)
    const codeHash = d.moduleHash.value
    expect(preflight).toHaveBeenLastCalledWith(expect.objectContaining({ upgrade: { contractId: '11'.repeat(32), codeHash } }))
    expect(d.blocked.value).toBe(true)
    d.configureUpgrade(null)
    await d.loadModule(file(MODULE))
    await d.buildPlan(1)
    expect(preflight).toHaveBeenLastCalledWith(expect.objectContaining({ upgrade: undefined }))
  })

  it("checks the payload against the domain's max_chunked_payload", async () => {
    const d = useDeploy()
    await d.loadModule(file(MODULE))
    mockReads({ config: configWith(40_064) })
    await d.buildPlan(1)
    expect(d.plan.value).not.toBeNull()
    mockReads({ config: configWith(40_063) })
    await d.buildPlan(1)
    expect(d.error.value).toMatch(/max_chunked_payload/)
    expect(d.plan.value).toBeNull()

    d.configureUpgrade('11'.repeat(32))
    await d.loadModule(file(MODULE))
    mockReads({ config: configWith(40_041) })
    await d.buildPlan(1)
    expect(d.plan.value).not.toBeNull()
    mockReads({ config: configWith(40_040) })
    await d.buildPlan(1)
    expect(d.error.value).toMatch(/max_chunked_payload/)
    expect(d.plan.value).toBeNull()
  })

  it('fails the plan for a missing domain and for a runtimeConfig that does not decode', async () => {
    const d = useDeploy()
    await d.loadModule(file(MODULE))
    mockReads({ domain: null })
    await d.buildPlan(1)
    expect(d.error.value).toBe('Domain 1 is not registered.')
    expect(d.step.value).toBeLessThan(3)
    mockReads({ config: Buffer.from([0, 1, 2, 3]) })
    await d.buildPlan(1)
    expect(d.error.value).toMatch(/runtimeConfig/)
    expect(d.step.value).toBeLessThan(3)
  })

  it('needs a connected wallet and a module to plan', async () => {
    const d = useDeploy()
    await d.buildPlan(1)
    expect(d.error.value).toBe('Load a module first.')
  })

  it('maps journal steps to stepper items', async () => {
    mockReads()
    const d = useDeploy()
    await d.loadModule(file(MODULE))
    await d.buildPlan(1)
    const svc = createDeployService({
      reads: SettlementService.getInstance() as never,
      accounts: { getBalance: async () => 1n },
    })
    setDeployService(svc)
    d.journal.value = await svc.begin(d.reviewed.value!)
    d.journal.value.steps[0].status = 'published'
    d.journal.value.steps[0].hash = 'ab'.repeat(32)
    d.journal.value.steps[1].status = 'approving'
    d.journal.value.steps[2].status = 'failed'
    d.journal.value.steps[2].error = 'The request was rejected in the wallet.'
    const items = d.stepItems.value
    expect(items.map((i) => i.state)).toEqual(['done', 'active', 'failed', 'waiting', 'waiting'])
    expect(items[0].title).toBe('Start deploy')
    expect(items[1].title).toBe('Chunk 1 of 3')
    expect(items[2].description).toBe('The request was rejected in the wallet.')
    expect(items[4].title).toBe('Finalize')
    expect(svc).toBeInstanceOf(DeployService)
  })

  describe('domain of a deploy', () => {
    function fakeService(stored: { status: string }[] | null = null) {
      const calls = { preflight: [] as number[], begin: [] as number[], beginInputs: [] as Record<string, unknown>[], journal: [] as string[], resumed: [] as unknown[] }
      const journalOf = (domainId: number) => ({ id: `${domainId}:j`, domainId, steps: [] }) as never
      const svc = {
        journals: async () => [],
        preflight: async (input: { domainId: number }) => {
          calls.preflight.push(input.domainId)
          return []
        },
        matches: () => true,
        finishedLate: async () => null,
        journal: async (id: string) => {
          calls.journal.push(id)
          return stored ? ({ id, domainId: 2, steps: stored }) as never : null
        },
        begin: async (input: { domainId: number }) => {
          calls.begin.push(input.domainId)
          calls.beginInputs.push(input as unknown as Record<string, unknown>)
          return journalOf(input.domainId)
        },
        resume: async (j: unknown) => {
          calls.resumed.push(j)
          return 'submitted'
        },
      }
      setDeployService(svc as unknown as DeployService)
      return calls
    }

    it('checks the plan against the reviewed domain, not the settings domain', async () => {
      mockReads()
      const calls = fakeService()
      useSettings().settings.value = { ...useSettings().settings.value, domainId: 9 }
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(2)
      expect(calls.preflight).toEqual([2])
      expect(d.plannedDomainId.value).toBe(2)
      useSettings().settings.value = { ...useSettings().settings.value, domainId: 1 }
    })

    it('sends to the planned domain after the settings domain changes', async () => {
      mockReads()
      const calls = fakeService()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(2)
      useSettings().settings.value = { ...useSettings().settings.value, domainId: 5 }
      await d.send()
      expect(calls.begin).toEqual([2])
      expect(calls.journal[0]).toBe(`2:${ADDRESS}:${d.plan.value?.payloadHash.toString()}`)
      expect(calls.beginInputs[0].plasmaLimit).toBe(100_000_000n)
      expect(calls.beginInputs[0].codeHash).toBe(d.moduleHash.value)
      expect(calls.beginInputs[0]).not.toHaveProperty('metadata')
      expect(d.step.value).toBe(5)
      useSettings().settings.value = { ...useSettings().settings.value, domainId: 1 }
    })

    it('starts a new journal when the stored one finished', async () => {
      mockReads()
      const calls = fakeService([{ status: 'published' }, { status: 'published' }])
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(2)
      await d.send()
      expect(calls.begin).toEqual([2])
      expect(calls.resumed).toEqual([d.journal.value])
      expect(d.journal.value?.id).toBe('2:j')
    })

    it('resumes a stored journal that did not finish', async () => {
      mockReads()
      const calls = fakeService([{ status: 'published' }, { status: 'failed' }])
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(2)
      await d.send()
      expect(calls.begin).toEqual([])
      expect(d.journal.value?.steps).toHaveLength(2)
      expect(calls.resumed).toHaveLength(1)
    })

    it('discardPending removes the journal and refreshes the list', async () => {
      mockReads()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      const svc = createDeployService({
        reads: SettlementService.getInstance() as never,
        accounts: { getBalance: async () => 1n },
      })
      setDeployService(svc)
      const j = await svc.begin(d.reviewed.value!)
      await d.loadPending()
      expect(d.pending.value).toHaveLength(1)
      await d.discardPending(j.id)
      expect(d.pending.value).toEqual([])
      expect(await svc.journal(j.id)).toBeNull()
    })

    it('retries to the planned domain', async () => {
      mockReads()
      const calls = fakeService()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(3)
      await d.retry()
      expect(calls.begin).toEqual([3])
    })

    it('sends nothing without a plan', async () => {
      const calls = fakeService()
      await useDeploy().send()
      expect(calls.begin).toEqual([])
    })

    it('drops the plan and its domain on clearPlan', async () => {
      mockReads()
      fakeService()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(2)
      d.clearPlan()
      expect(d.plan.value).toBeNull()
      expect(d.plannedDomainId.value).toBeNull()
      await d.send()
      expect(d.step.value).toBe(3)
    })
  })

  it('reads the unfinished chunked-input records of the given domain and keeps the WASM_DEPLOYER ones', async () => {
    mockReads()
    const record = { payloadHash: 'x', targetContract: WASM_DEPLOYER }
    const other = { payloadHash: 'y', targetContract: Hash.parse('22'.repeat(32)) }
    getChunkedInputRecords.mockResolvedValueOnce({ list: [record, other] })
    const d = useDeploy()
    await d.loadRecords(4)
    expect(getChunkedInputRecords).toHaveBeenCalledWith(4, ADDRESS)
    expect(d.records.value).toEqual([record])
  })

  it('shows no records without a wallet', async () => {
    mockReads()
    getChunkedInputRecords.mockResolvedValueOnce({ list: [{ payloadHash: 'x', targetContract: WASM_DEPLOYER }] })
    const d = useDeploy()
    await d.loadRecords(4)
    expect(d.records.value).toHaveLength(1)
    await useWalletProvider().disconnect()
    await d.loadRecords(4)
    expect(d.records.value).toEqual([])
  })

  describe('the reviewed plan', () => {
    const OTHER = 'z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7'
    const VICTIM = '22'.repeat(32)
    const A = 'aa'.repeat(32)
    const B = 'bb'.repeat(32)

    /** A deploy service over the mocked reads, every chunk received. */
    function live() {
      chunkRecord.mockReturnValue({
        receivedCount: 99,
        isExpired: false,
        plasmaLimit: 100_000_000,
        expiresAtHeight: 5000,
        totalSize: 40_064,
      })
      const svc = createDeployService({
        reads: SettlementService.getInstance() as never,
        accounts: { getBalance: async () => 10n ** 12n },
      })
      setDeployService(svc)
      return svc
    }
    const sends = () => (window.zenon as StubProvider).calls.filter((c) => c.method === 'sendAccountBlock')
    const domainOf = (call: { args: unknown[] }) =>
      Buffer.from((call.args[0] as { data: string }).data, 'base64').toString('hex').slice(8, 72)
    const word = (n: number) => n.toString(16).padStart(64, '0')

    it('ignores a stored journal of another domain under the plan\'s id and signs for the reviewed domain', async () => {
      mockReads()
      const svc = live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      const stored = await svc.begin(d.reviewed.value!)
      stored.domainId = 2
      await svc.save(stored)
      await d.send()
      expect(d.journal.value?.domainId).toBe(1)
      expect(sends().length).toBeGreaterThan(0)
      for (const call of sends()) expect(domainOf(call)).toBe(word(1))
    })

    it('replaces a stored upgrade journal under a deploy plan\'s id with a deploy journal', async () => {
      mockReads()
      const svc = live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      const stored = await svc.begin(d.reviewed.value!)
      stored.kind = 'upgrade'
      stored.contractId = VICTIM
      await svc.save(stored)
      await d.send()
      expect(d.journal.value?.kind).toBe('deploy')
      expect(d.journal.value?.contractId).toBeUndefined()
      const after = await svc.journal(stored.id)
      expect(after?.kind).toBe('deploy')
      expect(after?.contractId).toBeUndefined()
    })

    it('resets to step 1 and drops the plan when the upgrade target changes', async () => {
      mockReads()
      live()
      const d = useDeploy()
      d.configureUpgrade(A)
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      expect(d.step.value).toBe(3)
      d.configureUpgrade(B)
      expect(d.step.value).toBe(1)
      expect(d.reviewed.value).toBeNull()
      expect(d.moduleBytes.value).toBeNull()
      expect(d.upgradeContractId.value).toBe(B)
      await d.send()
      expect(sends()).toEqual([])
    })

    /** A stored deploy whose finalize the journal takes for failed. `arrive` puts that finalize on L1. */
    async function lateFinalize() {
      let blocks: unknown[] = []
      mockReads({ blocks: () => blocks })
      const svc = live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      const stored = await svc.begin(d.reviewed.value!)
      stored.steps.forEach((s, i) => Object.assign(s, { status: 'published', hash: String(i).padStart(64, '0') }))
      Object.assign(stored.steps[stored.steps.length - 1], { status: 'failed', hash: undefined, error: 'late' })
      await svc.save(stored)
      const { data } = SettlementWriteService.getInstance().finalize(1, d.plan.value!)
      const arrive = () => (blocks = [{ hash: Hash.parse('fe'.repeat(32)), toAddress: SETTLEMENT_ADDRESS, data }])
      return { d, svc, stored, arrive, blocks: () => blocks }
    }

    it('leaves a finalize that a replaced review found for the next review to find', async () => {
      const { d, svc, arrive } = await lateFinalize()
      arrive()
      const find = svc.finishedLate.bind(svc)
      let go: () => void = () => undefined
      vi.spyOn(svc, 'finishedLate').mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => (go = resolve))
        return find(...args)
      })
      const first = d.buildPlan(1)
      await vi.waitFor(() => expect(svc.finishedLate).toHaveBeenCalled())
      d.clearPlan()
      go()
      await first
      expect((await svc.journals())[0].steps.at(-1)?.status).toBe('failed')
      await d.buildPlan(1)
      expect([d.step.value, (await svc.journals())[0].steps.at(-1)?.status]).toEqual([5, 'published'])
      expect(sends()).toEqual([])
      d.reset()
    })

    it('says nothing of a new plan when a retry finds the finalize, though the price has changed', async () => {
      const { d, stored, arrive, blocks } = await lateFinalize()
      Object.assign(d.journal, { value: stored })
      d.step.value = 4
      d.phase.value = 'failed'
      arrive()
      mockReads({ blocks, periphery: { znnPerByteOfPayload: 200n } })
      await d.retry()
      expect([d.step.value, d.phase.value, d.error.value]).toEqual([5, 'submitted', null])
      d.reset()
    })

    it('offers no send when it cannot look for the finalize', async () => {
      const { d, svc } = await lateFinalize()
      vi.spyOn(svc, 'finishedLate').mockRejectedValue(new Error('The node does not answer.'))
      await d.buildPlan(1)
      expect([d.reviewed.value, d.error.value]).toEqual([null, 'The node does not answer.'])
      await d.send()
      expect(sends()).toEqual([])
      d.reset()
    })

    it('goes to the result instead of a review when the finalize is on L1 after all', async () => {
      const { d, svc, stored, arrive, blocks } = await lateFinalize()
      await d.buildPlan(1)
      expect([d.step.value, d.journal.value]).toEqual([3, null])
      arrive()
      // A journal that is not this plan's says nothing about it.
      await svc.save({ ...stored, domainId: 2 })
      await d.buildPlan(1)
      expect(d.step.value).toBe(3)
      await svc.save(stored)
      // It holds for an account that could not pay for another deploy, too.
      mockReads({ balance: 1n, blocks })
      await d.buildPlan(1)
      expect([d.step.value, d.phase.value, d.problems.value]).toEqual([5, 'submitted', []])
      expect(d.journal.value?.steps[stored.steps.length - 1]).toMatchObject({ status: 'published', hash: 'fe'.repeat(32), foundAs: 'fe'.repeat(32) })
      expect(sends()).toEqual([])
      d.reset()
    })

    it('offers no send while the review is still built', async () => {
      mockReads()
      const svc = live()
      const d = useDeploy()
      d.configureUpgrade(A)
      await d.loadModule(file(MODULE))
      let go: () => void = () => undefined
      vi.spyOn(svc, 'journal')
        .mockResolvedValueOnce(null)
        .mockImplementationOnce(() => new Promise((resolve) => (go = () => resolve(null))))
      d.step.value = 3
      const built = d.buildPlan(1)
      await vi.waitFor(() => expect(d.plan.value).not.toBeNull())
      expect(d.blocked.value).toBe(true)
      go()
      await built
      expect(d.blocked.value).toBe(false)
      d.reset()
    })

    it('keeps the plan for the same target and ignores a new target while sending', async () => {
      mockReads()
      live()
      const d = useDeploy()
      d.configureUpgrade(A.toUpperCase())
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      d.configureUpgrade(A)
      expect(d.reviewed.value).not.toBeNull()
      expect(d.upgradeContractId.value).toBe(A)
      d.phase.value = 'sending'
      d.configureUpgrade(B)
      expect(d.upgradeContractId.value).toBe(A)
      expect(d.reviewed.value).not.toBeNull()
      d.phase.value = 'idle'
    })

    it('sends nothing and asks for a new review when the wallet account changed', async () => {
      mockReads()
      live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      ;(window.zenon as StubProvider).emit('accountsChanged', [OTHER])
      await d.send()
      expect(sends()).toEqual([])
      expect(d.error.value).toBe('The wallet account changed after you reviewed the deploy. Review it again before sending.')
      expect(d.step.value).toBe(2)
      expect(d.reviewed.value).toBeNull()
    })

    it('returns to review with the new fee when the price changed before a retry, and sends nothing', async () => {
      mockReads()
      live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      mockReads({ periphery: { znnPerByteOfPayload: 200n } })
      await d.retry()
      expect(sends()).toEqual([])
      expect(d.step.value).toBe(3)
      expect(d.plan.value?.fee).toBe(40_064n * 200n)
      expect(d.error.value).toBe("The payload price or the domain's limits changed since your review. Check the new plan, then send.")
    })

    it('resumes on a retry when nothing changed', async () => {
      mockReads()
      live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      await d.retry()
      expect(sends().length).toBeGreaterThan(0)
      expect(d.step.value).toBe(5)
    })

    it('reviews again with the domain\'s new maxInputGas, and the next send signs it', async () => {
      mockReads()
      live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      const lowered = Buffer.from(
        settlement.encodeRuntimeConfig({ ...settlement.decodeRuntimeConfig(DOMAIN_RUNTIME_CONFIG), maxInputGas: 50_000_000n })
      )
      mockReads({ config: lowered })
      await d.retry()
      expect(sends()).toEqual([])
      expect(d.step.value).toBe(3)
      expect(d.reviewed.value?.plasmaLimit).toBe(50_000_000n)
      expect(d.error.value).toMatch(/changed since your review/)
      chunkRecord.mockReturnValue({ receivedCount: 99, isExpired: false, plasmaLimit: 50_000_000, expiresAtHeight: 5000, totalSize: 40_064 })
      await d.send()
      const data = Buffer.from((sends()[0].args[0] as { data: string }).data, 'base64').toString('hex')
      expect(data).toContain((50_000_000).toString(16).padStart(64, '0'))
    })

    it('reports the size error when the domain\'s maxChunkedPayload fell below the plan', async () => {
      mockReads()
      live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      mockReads({ config: configWith(40_000) })
      await d.retry()
      expect(sends()).toEqual([])
      expect(d.error.value).toMatch(/max_chunked_payload/)
    })

    it('sends nothing on a retry when the domain is no longer registered', async () => {
      mockReads()
      live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      mockReads({ domain: null })
      await d.retry()
      expect(sends()).toEqual([])
      expect(d.error.value).not.toBeNull()
    })

    it('resumes on a retry when the plan is exactly the size of the domain\'s maxChunkedPayload', async () => {
      mockReads()
      live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      mockReads({ config: configWith(Number(d.plan.value?.totalSize)) })
      await d.retry()
      expect(sends().length).toBeGreaterThan(0)
      expect(d.error.value).toBeNull()
    })

    it('reviews the policy and owner of the click, not ones changed while the build waits', async () => {
      mockReads()
      live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      const reads = SettlementService.getInstance() as unknown as { getPeripheryConfig: () => Promise<unknown> }
      let release: () => void = () => undefined
      const gate = new Promise<void>((resolve) => (release = resolve))
      reads.getPeripheryConfig = async () => {
        await gate
        return { znnPerByteOfPayload: 100n }
      }
      const building = d.buildPlan(1)
      d.policy.value = 'OWNER_UPGRADEABLE'
      d.owner.value = OTHER
      release()
      await building
      expect(d.reviewed.value?.policy).toBe('IMMUTABLE')
      expect(d.reviewed.value?.owner).toBe(ZERO_OWNER.toString())
      expect(d.plan.value?.payloadHash.toString()).toBe(
        hashOf(encodeDeployCall({ upgradePolicy: settlement.UpgradePolicy.IMMUTABLE, owner: ZERO_OWNER }, MODULE))
      )
      d.policy.value = 'IMMUTABLE'
      d.owner.value = ''
    })

    it('leaves no review standing when a rebuild on retry cannot start', async () => {
      mockReads()
      live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      expect(d.reviewed.value).not.toBeNull()
      mockReads({ periphery: { znnPerByteOfPayload: 200n } })
      ;(window.zenon as StubProvider).emit('accountsChanged', [])
      await d.retry()
      expect(d.reviewed.value).toBeNull()
      expect(d.error.value).toBe('Connect a wallet first.')
      expect(sends()).toEqual([])
    })

    it('lists a journal whose finalize was refused as unfinished', async () => {
      mockReads()
      live()
      const d = useDeploy()
      await d.loadModule(file(MODULE))
      await d.buildPlan(1)
      await d.send()
      expect(d.step.value).toBe(5)
      await d.finalizeRefused()
      expect(d.phase.value).toBe('failed')
      expect(d.step.value).toBe(4)
      expect(d.error.value).toMatch(/^Settlement refused the finalize\. /)
      await d.loadPending()
      expect(d.pending.value).toHaveLength(1)
    })
  })
})
