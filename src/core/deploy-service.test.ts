import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Address, Hash, SETTLEMENT_ADDRESS, SettlementContract, Zenon, settlement } from 'znn-typescript-sdk'
import type { AccountBlockTemplate, SettlementChunkedInputRecord } from 'znn-typescript-sdk'
import { NotFoundError, StaleAnswerError, WASM_DEPLOYER, encodeDeployCall, encodeUpgradeCall, sha3 } from 'zeno-client'
import type { ContractView } from 'zeno-client'
import { DeployService, STORAGE_KEY_DEPLOY_JOURNALS, createDeployService, journalId } from './deploy-service'
import type { DeployContracts, DeployDeps, DeployJournal, DeploySends, ReviewedPlan } from './deploy-service'
import { GatewayService } from './gateway-service'
import { SettlementWriteService } from './settlement-write-service'
import { StubProvider } from './stub-provider'
import { SignerMismatchError, WalletError } from './wallet-provider'
import { WalletProviderService } from './wallet-provider-service'
import { ZenonService } from './zenon-service'

const DEPLOYER = 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp'
const MODULE = Uint8Array.from({ length: 40_000 }, (_, i) => (i * 7) % 251) // 3 chunks
const MODULE_HASH = Buffer.from(sha3(MODULE)).toString('hex')
const PLASMA_LIMIT = 100_000_000n
const DOMAIN_CONFIG = settlement.encodeRuntimeConfig({
  maxCallPayload: 8192, maxInputGas: PLASMA_LIMIT, maxReturnData: 4096, maxExecutionResult: 32768,
  maxStateValueSize: 16384, maxEventsPerExecution: 64, maxEventDataSize: 1024, maxTopicsPerEvent: 4,
  maxOutboxPerExecution: 32, maxChunkedPayload: 262144, storageFees: 0,
})
const ZERO_OWNER = Address.fromCore(Buffer.alloc(20)).toString()

/** The reviewed plan of a deploy of the test module into domain 1. */
const rv = (plan: settlement.ChunkedInputPlan, over: Partial<ReviewedPlan> = {}): ReviewedPlan => ({
  mode: 'deploy',
  domainId: 1,
  deployer: DEPLOYER,
  upgradeContractId: null,
  codeHash: MODULE_HASH,
  policy: 'IMMUTABLE',
  owner: ZERO_OWNER,
  plasmaLimit: PLASMA_LIMIT,
  plan,
  ...over,
})
const rvUp = (plan: settlement.ChunkedInputPlan, over: Partial<ReviewedPlan> = {}) =>
  rv(plan, { mode: 'upgrade', upgradeContractId: '11'.repeat(32), policy: null, owner: null, ...over })
/** The reviewed plan a journal of this file was begun from. */
const rvOf = (journal: DeployJournal, plan: settlement.ChunkedInputPlan) =>
  journal.kind === 'upgrade' ? rvUp(plan, { domainId: journal.domainId }) : rv(plan, { domainId: journal.domainId })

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

interface Rig {
  service: DeployService
  deps: DeployDeps
  sent: AccountBlockTemplate[]
  signers: string[]
  storage: MemoryStorage
  state: {
    record: Partial<SettlementChunkedInputRecord> | null
    /** Called on each poll to move the record along. */
    onPoll?: (polls: number) => void
    polls: number
    failSendAt: Set<number>
    balance: bigint
    periphery: { znnPerByteOfPayload: bigint } | null
    domain: { status: number; runtimeConfig: Uint8Array } | null
    pause: { global: { submitPaused: boolean; submitEndHeight: number } | null; domains: { domainId: number; submitPaused: boolean; submitEndHeight: number }[] }
    frontier: number
    sleeps: number
    contract: Awaited<ReturnType<DeployContracts['getContract']>>
    /** The arguments of each contract read. */
    contractReads: unknown[][]
    /** The finalize that the node shows, whatever the journal says. Undefined while it does not show the last start. */
    finalize: string | null | undefined
    /** The node has the last start, but not yet in a momentum that Settlement received it. */
    isUnpaired?: boolean
    /** The arguments of each search for it. */
    finds: Parameters<DeploySends['find']>[]
  }
}

/** A contract the deployer owns and can upgrade, running another module. */
const owned: ContractView = {
  codeHash: '44'.repeat(32), sourceCodeHash: '55'.repeat(32), upgradePolicy: 'OWNER_UPGRADEABLE', owner: DEPLOYER,
  ownerCaller: null, quota: null, nativeAddress: null,
}

const planOf = (writer: SettlementWriteService, upgrade = false, module = MODULE) =>
  writer.planChunkedInput(
    upgrade
      ? encodeUpgradeCall(Hash.parse('11'.repeat(32)), module)
      : encodeDeployCall({ upgradePolicy: settlement.UpgradePolicy.IMMUTABLE, owner: Address.fromCore(Buffer.alloc(20)) }, module),
    100n,
    1_000_000
  )

function rig(): Rig {
  const zenonService = { getZenon: () => Zenon.getInstance(), ensureInitialized: async () => undefined }
  const writer = new SettlementWriteService(zenonService)
  const sent: AccountBlockTemplate[] = []
  const signers: string[] = []
  const storage = new MemoryStorage()
  const state: Rig['state'] = {
    record: null,
    polls: 0,
    failSendAt: new Set(),
    balance: 10n ** 12n,
    periphery: { znnPerByteOfPayload: 100n },
    domain: { status: 0, runtimeConfig: DOMAIN_CONFIG },
    pause: { global: null, domains: [] },
    frontier: 100,
    sleeps: 0,
    contract: { view: owned, checked: true },
    contractReads: [],
    finalize: null,
    finds: [],
  }
  const deps: DeployDeps = {
    reads: {
      getDomain: async () => state.domain,
      getPauseState: async () => state.pause as never,
      getFrontierHeight: async () => state.frontier,
      getPeripheryConfig: async () => state.periphery,
      getChunkedInputRecord: async () => {
        state.polls++
        state.onPoll?.(state.polls)
        return (state.record as SettlementChunkedInputRecord | null) ?? null
      },
    },
    accounts: { getBalance: async () => state.balance },
    contracts: { getContract: async (...args) => (state.contractReads.push(args), state.contract) },
    sends: {
      find: async (...args) => {
        state.finds.push(args)
        const start = state.finalize === undefined ? 'missing' : state.isUnpaired ? 'sent' : 'received'
        return { hash: state.finalize ?? null, start }
      },
    },
    writer,
    wallet: {
      send: async (template, signer) => {
        const index = sent.length
        signers.push(signer)
        if (state.failSendAt.has(index)) {
          state.failSendAt.delete(index)
          throw new WalletError('The request was rejected in the wallet.', 'rejected', 4001)
        }
        sent.push(template)
        return { hash: String(index).padStart(64, '0') }
      },
    },
    storage,
    sleep: async () => {
      state.sleeps++
    },
    pollIntervalMs: 1,
    maxPolls: 5,
    recordWaitPolls: 3,
  }
  return { service: new DeployService(deps), deps, sent, signers, storage, state }
}

const record = (payloadHash: Hash, received: number, expired = false): Partial<SettlementChunkedInputRecord> => ({
  payloadHash,
  receivedCount: received,
  isExpired: expired,
  plasmaLimit: Number(PLASMA_LIMIT),
  expiresAtHeight: 5000,
  totalSize: 40_064,
})

/** Which Settlement method a sent template calls, by matching its calldata. */
function sendNames(sent: AccountBlockTemplate[]): string[] {
  return sent.map((t) => {
    const selector = Buffer.from(t.data).subarray(0, 4).toString('hex')
    return NAMES[selector] ?? selector
  })
}

let NAMES: Record<string, string> = {}

beforeAll(async () => {
  Zenon.setChainID(1)
  NAMES = {}
  for (const name of ['ChunkedInputStart', 'ChunkedInputChunk', 'ChunkedInputFinalize']) {
    NAMES[SettlementContract.abi.getSighash(name).replace(/^0x/, '')] = name
  }
})

describe('DeployService', () => {
  afterEach(() => vi.restoreAllMocks())

  describe('preflight', () => {
    it('passes for a funded account on an active domain with prices set', async () => {
      const r = rig()
      expect(await r.service.preflight({ domainId: 1, deployer: DEPLOYER, fee: 1000n })).toEqual([])
    })

    it('blocks when the periphery price is unset', async () => {
      const r = rig()
      r.state.periphery = null
      const problems = await r.service.preflight({ domainId: 1, deployer: DEPLOYER, fee: 1n })
      expect(problems.map((p) => p.kind)).toEqual(['peripheryUnset'])
    })

    it('blocks a paused domain, an unknown domain and a short balance', async () => {
      const r = rig()
      r.state.domain = { status: settlement.DomainStatus.PAUSED, runtimeConfig: DOMAIN_CONFIG }
      r.state.balance = 5n
      const paused = await r.service.preflight({ domainId: 1, deployer: DEPLOYER, fee: 10n })
      expect(paused.map((p) => p.kind).sort()).toEqual(['domainPaused', 'insufficientZnn'])
      r.state.domain = null
      const unknown = await r.service.preflight({ domainId: 9, deployer: DEPLOYER, fee: 1n })
      expect(unknown.map((p) => p.kind)).toContain('unknownDomain')
    })

    describe('of an upgrade', () => {
      const TARGET = '11'.repeat(32)
      const input = { domainId: 1, deployer: DEPLOYER, fee: 1n, upgrade: { contractId: TARGET, codeHash: MODULE_HASH } }
      const kinds = (problems: { kind: string }[]) => problems.map((p) => p.kind)

      it('passes for the owner of an upgradeable contract that runs another module', async () => {
        const r = rig()
        expect(await r.service.preflight(input)).toEqual([])
        expect(r.state.contractReads).toEqual([[1, TARGET]])
      })

      it.each<[string, Partial<ContractView>, string[]]>([
        ['a contract that does not exist', { codeHash: null, sourceCodeHash: null, upgradePolicy: null, owner: null }, ['noContract']],
        ['an immutable contract', { upgradePolicy: 'IMMUTABLE', owner: null }, ['immutable']],
        ["another account's contract", { owner: ZERO_OWNER }, ['notOwner']],
        ['the module the contract runs', { sourceCodeHash: MODULE_HASH.toUpperCase() }, ['sameModule']],
        ["the module another account's contract runs", { owner: ZERO_OWNER, sourceCodeHash: MODULE_HASH }, ['notOwner', 'sameModule']],
      ])('blocks %s, which would be rejected after the fee is paid', async (_name, over, expected) => {
        const r = rig()
        r.state.contract = { view: { ...owned, ...over }, checked: true }
        const problems = await r.service.preflight(input)
        expect(kinds(problems)).toEqual(expected)
        for (const p of problems) expect(p.message).toContain('The upgrade would be rejected and its fee kept.')
        if (expected.includes('notOwner')) expect(problems[0].message).toContain(ZERO_OWNER)
      })

      it('blocks while the contract is not checked, whatever the answer says', async () => {
        const r = rig()
        r.state.contract = { view: owned, checked: false }
        expect(kinds(await r.service.preflight(input))).toEqual(['contractUnchecked'])
        r.state.contract = { view: null, checked: true }
        expect(kinds(await r.service.preflight(input))).toEqual(['noContract'])
      })

      it('reads no contract for a deploy or in an unknown domain', async () => {
        const r = rig()
        await r.service.preflight({ ...input, upgrade: undefined })
        r.state.domain = null
        expect(kinds(await r.service.preflight(input))).toEqual(['unknownDomain'])
        expect(r.state.contractReads).toEqual([])
      })

      it('reads the contract at the latest tag and its check from the live gateway', async () => {
        const check = { proofs: 3, rootChecked: true, pathsChecked: true }
        const contract = vi.fn(async () => ({ result: owned, check }))
        const contracts = vi.fn(async () => ({ contract }))
        vi.spyOn(GatewayService, 'getInstance').mockReturnValue({ client: async () => ({ contracts }) } as never)
        const live = createDeployService({
          reads: rig().deps.reads as never,
          accounts: { getBalance: async () => 10n },
        })
        expect(await live.preflight(input)).toEqual([])
        expect(contracts).toHaveBeenCalledWith(1)
        expect(contract).toHaveBeenCalledWith(TARGET, 'latest')
        check.rootChecked = false
        expect(kinds(await live.preflight(input))).toEqual(['contractUnchecked'])

        // At `latest` the client throws while one of the two does not have the newest batch yet.
        for (const err of [new NotFoundError('batch 4 not found', -32004), new StaleAnswerError('zeno_read', 'Settlement holds no batch 4 yet')]) {
          contract.mockRejectedValueOnce(err)
          expect(kinds(await live.preflight(input))).toEqual(['contractUnchecked'])
        }
        contract.mockRejectedValueOnce(new Error('the gateway does not answer'))
        await expect(live.preflight(input)).rejects.toThrow('the gateway does not answer')
      })
    })
  })

  describe('journals', () => {
    it('begins a journal with one step per send and saves it', async () => {
      const r = rig()
      const plan = planOf(r.deps.writer as SettlementWriteService)
      const journal = await r.service.begin(rv(plan, { domainId: 1 }))
      expect(journal.steps.map((s) => s.id)).toEqual(['start', 'chunk-0', 'chunk-1', 'chunk-2', 'finalize'])
      expect(journal.id).toBe(journalId(1, DEPLOYER, plan.payloadHash.toString()))
      expect(journal.fee).toBe((40_064n * 100n).toString())
      expect(journal.plasmaLimit).toBe('100000000')
      expect(journal.codeHash).toBe(MODULE_HASH)
      expect(r.storage.data.has('zeno-chunked-input-journals')).toBe(true)
      expect(STORAGE_KEY_DEPLOY_JOURNALS).toBe('zeno-chunked-input-journals')
      expect((await r.service.journals()).map((j) => j.id)).toEqual([journal.id])
      expect((await r.service.journal(journal.id))?.payloadHash).toBe(plan.payloadHash.toString())
      await r.service.remove(journal.id)
      expect(await r.service.journals()).toEqual([])
    })

    it('ends an upgrade journal with a finalize step', async () => {
      const r = rig()
      const plan = planOf(r.deps.writer as SettlementWriteService, true)
      const journal = await r.service.begin(rvUp(plan))
      expect(journal.steps[journal.steps.length - 1].kind).toBe('finalize')
    })
  })

  describe('run', () => {
    const start = async (r: Rig, upgrade = false) => {
      const plan = planOf(r.deps.writer as SettlementWriteService, upgrade)
      const journal = await r.service.begin(upgrade ? rvUp(plan) : rv(plan))
      return { plan, journal }
    }

    it('sends start, every chunk in order, then finalize with the fee', async () => {
      const r = rig()
      const { plan, journal } = await start(r)
      r.state.record = record(plan.payloadHash, 3)
      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('submitted')
      expect(sendNames(r.sent)).toEqual([
        'ChunkedInputStart',
        'ChunkedInputChunk',
        'ChunkedInputChunk',
        'ChunkedInputChunk',
        'ChunkedInputFinalize',
      ])
      expect(BigInt(r.sent[4].amount as bigint)).toBe(plan.fee)
      expect(journal.steps.every((s) => s.status === 'published')).toBe(true)
      expect(journal.steps[0].hash).toBe('0'.repeat(64))
      expect(r.signers).toEqual(Array(5).fill(DEPLOYER))
    })

    it('signs each block exactly as the writer builds it from the reviewed plan', async () => {
      const r = rig()
      const { plan, journal } = await start(r)
      r.state.record = record(plan.payloadHash, 3)
      await r.service.run(journal, rvOf(journal, plan))
      const writer = r.deps.writer as SettlementWriteService
      const expected = [
        writer.start(1, plan, PLASMA_LIMIT),
        writer.chunk(1, plan, 0),
        writer.chunk(1, plan, 1),
        writer.chunk(1, plan, 2),
        writer.finalize(1, plan),
      ]
      expect(r.sent.map((t) => Buffer.from(t.data).toString('hex'))).toEqual(
        expected.map((t) => Buffer.from(t.data).toString('hex'))
      )
      expect(r.sent.map((t) => String(t.amount))).toEqual(expected.map((t) => String(t.amount)))
    })

    it('fails the start without a hash when the wallet reply names no block hash or height, and sends no chunk', async () => {
      const r = rig()
      const stub = new StubProvider()
      stub.results.sendAccountBlock = { address: DEPLOYER }
      const checks = {
        nodeChainId: async () => 1,
        frontierBlockHeight: async () => 0,
        blockAt: vi.fn(async () => null),
        blockByHash: vi.fn(async () => null),
      }
      const wallet = new WalletProviderService(() => stub, checks, {
        replyTimeoutMs: 1000,
        readBackAttempts: 1,
        readBackIntervalMs: 0,
      })
      const service = new DeployService({ ...r.deps, wallet })
      const { plan, journal } = await start(r)
      r.state.record = record(plan.payloadHash, 3)
      expect(await service.run(journal, rvOf(journal, plan))).toBe('failed')
      expect(journal.steps[0].status).toBe('failed')
      expect(journal.steps[0].hash).toBeUndefined()
      expect(journal.steps[0].error).toContain('did not return the hash and height')
      expect(stub.sent).toHaveLength(1)
      expect(checks.blockAt).not.toHaveBeenCalled()
    })

    it('fails the start without a hash when the wallet reports another signer, and sends no chunk', async () => {
      const r = rig()
      const { plan, journal } = await start(r)
      r.deps.wallet.send = async () => {
        throw new SignerMismatchError('The wallet published this send (cd) from z1other, not the deployer.', 'cd', 'z1other')
      }
      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('failed')
      expect(journal.steps[0].status).toBe('failed')
      expect(journal.steps[0].hash).toBeUndefined()
      expect(journal.steps[0].error).toContain('z1other')
      expect(journal.steps.slice(1).every((s) => s.status === 'waiting')).toBe(true)
    })

    it('keeps the published steps, records no hash and sends nothing more when a later send reports another signer', async () => {
      const r = rig()
      const { plan, journal } = await start(r)
      r.state.record = record(plan.payloadHash, 3)
      const send = r.deps.wallet.send
      let calls = 0
      r.deps.wallet.send = async (template, signer) => {
        if (calls++ === 2) throw new SignerMismatchError('The wallet published this send (cd) from z1other.', 'cd', 'z1other')
        return send(template, signer)
      }
      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('failed')
      expect(journal.steps.map((s) => s.status)).toEqual(['published', 'published', 'failed', 'waiting', 'waiting'])
      expect(journal.steps[2].hash).toBeUndefined()
      expect(journal.steps[2].error).toContain('z1other')
      expect(calls).toBe(3)
    })

    it('sends start, chunks and finalize to the journal domain and polls its records', async () => {
      const r = rig()
      const writer = r.deps.writer as SettlementWriteService
      const seen: Record<string, number[]> = { start: [], chunk: [], finalize: [] }
      for (const name of ['start', 'chunk', 'finalize'] as const) {
        const original = writer[name].bind(writer) as (...args: unknown[]) => AccountBlockTemplate
        vi.spyOn(writer, name).mockImplementation(((...args: unknown[]) => {
          seen[name].push(args[0] as number)
          return original(...args)
        }) as never)
      }
      const polled: number[] = []
      const reads = r.deps.reads as { getChunkedInputRecord: (d: number, a: string, h: Hash) => Promise<unknown> }
      const original = reads.getChunkedInputRecord
      const asked: string[] = []
      reads.getChunkedInputRecord = (d, a, h) => {
        polled.push(d)
        asked.push(`${a}:${h.toString()}`)
        return original(d, a, h)
      }
      const plan = planOf(writer)
      const journal = await r.service.begin(rv(plan, { domainId: 2 }))
      expect(journal.id).toBe(journalId(2, DEPLOYER, plan.payloadHash.toString()))
      r.state.record = record(plan.payloadHash, 3)
      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('submitted')
      expect(seen.start).toEqual([2])
      expect(seen.chunk).toEqual([2, 2, 2])
      expect(seen.finalize).toEqual([2])
      expect(polled.length).toBeGreaterThan(0)
      expect(new Set(polled)).toEqual(new Set([2]))
      expect(new Set(asked)).toEqual(new Set([`${DEPLOYER}:${plan.payloadHash.toString()}`]))
    })

    it('sends the upgrade to the journal domain', async () => {
      const r = rig()
      const writer = r.deps.writer as SettlementWriteService
      const seen: number[] = []
      const original = writer.finalize.bind(writer)
      vi.spyOn(writer, 'finalize').mockImplementation(((...args: Parameters<typeof original>) => {
        seen.push(args[0])
        return original(...args)
      }) as never)
      const plan = planOf(writer, true)
      const journal = await r.service.begin(rvUp(plan, { domainId: 3 }))
      r.state.record = record(plan.payloadHash, 3)
      await r.service.run(journal, rvOf(journal, plan))
      expect(seen).toEqual([3])
    })

    it('puts WASM_DEPLOYER and the plasma limit in the start calldata', async () => {
      const r = rig()
      const { plan, journal } = await start(r)
      r.state.record = record(plan.payloadHash, 3)
      await r.service.run(journal, rvOf(journal, plan))
      const data = Buffer.from(r.sent[0].data).toString('hex')
      expect(data).toContain(WASM_DEPLOYER.toString())
      expect(data).toContain((100_000_000).toString(16).padStart(64, '0'))
    })

    it('adopts the fee of a plan priced differently', async () => {
      const r = rig()
      const { journal } = await start(r)
      const writer = r.deps.writer as SettlementWriteService
      const repriced = writer.planChunkedInput(
        encodeDeployCall({ upgradePolicy: settlement.UpgradePolicy.IMMUTABLE, owner: Address.fromCore(Buffer.alloc(20)) }, MODULE),
        200n,
        1_000_000
      )
      r.state.record = record(repriced.payloadHash, 3)
      expect(await r.service.run(journal, rvOf(journal, repriced))).toBe('submitted')
      expect(BigInt(r.sent[4].amount as bigint)).toBe(40_064n * 200n)
      expect((await r.service.journal(journal.id))?.fee).toBe((40_064n * 200n).toString())
    })

    it('waits for Settlement to receive every chunk before it finalizes', async () => {
      const r = rig()
      const { plan, journal } = await start(r)
      r.state.record = record(plan.payloadHash, 1)
      r.state.onPoll = (polls) => {
        r.state.record = record(plan.payloadHash, polls >= 3 ? 3 : 1)
      }
      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('submitted')
      expect(r.state.sleeps).toBe(2)
      expect(sendNames(r.sent).at(-1)).toBe('ChunkedInputFinalize')
    })

    it('fails the last step when the chunks are not received in time', async () => {
      const r = rig()
      const { plan, journal } = await start(r)
      r.state.record = record(plan.payloadHash, 1)
      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('failed')
      const last = journal.steps[journal.steps.length - 1]
      expect(last.status).toBe('failed')
      expect(last.error).toMatch(/every chunk/)
      expect(sendNames(r.sent)).not.toContain('ChunkedInputFinalize')
    })

    it('fails the last step when the record expires before every chunk is received', async () => {
      const r = rig()
      const { plan, journal } = await start(r)
      r.state.record = record(plan.payloadHash, 3, true)
      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('failed')
      expect(journal.steps[journal.steps.length - 1].status).toBe('failed')
      expect(journal.steps[journal.steps.length - 1].error).toBe(
        'The L1 record expired before Settlement received every chunk. Retry starts the deploy over.'
      )
      expect(r.state.polls).toBe(1)
      expect(r.state.sleeps).toBe(0)
      expect(sendNames(r.sent)).not.toContain('ChunkedInputFinalize')
    })

    it('fails the finalize step when the wallet rejects the fee send and keeps the chunks published', async () => {
      const r = rig()
      const { plan, journal } = await start(r)
      r.state.record = record(plan.payloadHash, 3)
      r.state.failSendAt.add(4) // the fifth send: finalize
      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('failed')
      expect(journal.steps.map((s) => s.status)).toEqual(['published', 'published', 'published', 'published', 'failed'])
      expect(journal.steps[4].error).toBe('The request was rejected in the wallet.')
    })

    it('stops at a rejected send and continues from it on the next run', async () => {
      const r = rig()
      const { plan, journal } = await start(r)
      r.state.record = record(plan.payloadHash, 3)
      r.state.failSendAt.add(2) // the third send: chunk 1
      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('failed')
      expect(journal.steps.map((s) => s.status)).toEqual(['published', 'published', 'failed', 'waiting', 'waiting'])
      expect(journal.steps[2].error).toBe('The request was rejected in the wallet.')
      expect(sendNames(r.sent)).toEqual(['ChunkedInputStart', 'ChunkedInputChunk'])

      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('submitted')
      expect(sendNames(r.sent)).toEqual([
        'ChunkedInputStart',
        'ChunkedInputChunk',
        'ChunkedInputChunk',
        'ChunkedInputChunk',
        'ChunkedInputFinalize',
      ])
    })

    it('persists the journal after every step', async () => {
      const r = rig()
      const { plan, journal } = await start(r)
      r.state.record = record(plan.payloadHash, 3)
      const seen: string[] = []
      await r.service.run(journal, rvOf(journal, plan), { onUpdate: (j) => seen.push(j.steps.map((s) => s.status[0]).join('')) })
      expect(seen.length).toBeGreaterThan(5)
      const saved = (await r.service.journal(journal.id)) as DeployJournal
      expect(saved.steps.every((s) => s.status === 'published')).toBe(true)
    })

    it('sends an upgrade as start, chunks and a finalize with the fee', async () => {
      const r = rig()
      const { plan, journal } = await start(r, true)
      r.state.record = record(plan.payloadHash, 3)
      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('submitted')
      const last = r.sent[r.sent.length - 1]
      expect(sendNames(r.sent)).toEqual(['ChunkedInputStart', 'ChunkedInputChunk', 'ChunkedInputChunk', 'ChunkedInputChunk', 'ChunkedInputFinalize'])
      expect(BigInt(last.amount as bigint)).toBe(plan.fee)
    })

    it('refuses a plan that does not match the journal', async () => {
      const r = rig()
      const { plan, journal } = await start(r)
      const different = planOf(r.deps.writer as SettlementWriteService, false, Uint8Array.of(1, 2, 3))
      await expect(r.service.run(journal, rvOf(journal, different))).rejects.toThrow('The journal does not match the reviewed plan.')
      expect(plan.payloadHash.toString()).toBe(journal.payloadHash)
    })
  })

  describe('resume', () => {
    const journalWith = async (r: Rig, published: number, upgrade = false) => {
      const plan = planOf(r.deps.writer as SettlementWriteService, upgrade)
      const journal = await r.service.begin(upgrade ? rvUp(plan) : rv(plan))
      journal.steps.slice(0, published).forEach((s, i) => {
        s.status = 'published'
        s.hash = String(i).padStart(64, 'a')
      })
      return { plan, journal }
    }

    it('resends only the steps that were not published while the record lives', async () => {
      const r = rig()
      const { plan, journal } = await journalWith(r, 2) // start and chunk 0 published
      r.state.record = record(plan.payloadHash, 3)
      journal.steps[2].status = 'failed'
      expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
      expect(sendNames(r.sent)).toEqual(['ChunkedInputChunk', 'ChunkedInputChunk', 'ChunkedInputFinalize'])
    })

    it('resends every chunk when the finalize failed on a short live record with every chunk published', async () => {
      const r = rig()
      const { plan, journal } = await journalWith(r, 4) // start and three chunks published
      journal.steps[4].status = 'failed'
      r.state.record = record(plan.payloadHash, 2)
      r.state.onPoll = (polls) => {
        if (polls > 1) r.state.record = record(plan.payloadHash, 3)
      }
      expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
      expect(sendNames(r.sent)).toEqual(['ChunkedInputChunk', 'ChunkedInputChunk', 'ChunkedInputChunk', 'ChunkedInputFinalize'])
    })

    it('waits for the receives instead of resending when the finalize has not failed', async () => {
      const r = rig()
      const { plan, journal } = await journalWith(r, 4)
      r.state.record = record(plan.payloadHash, 2)
      r.state.onPoll = (polls) => {
        if (polls > 1) r.state.record = record(plan.payloadHash, 3)
      }
      expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
      expect(sendNames(r.sent)).toEqual(['ChunkedInputFinalize'])
    })

    it('resends only the unpublished chunks when a short live record has a chunk not published', async () => {
      const r = rig()
      const { plan, journal } = await journalWith(r, 2)
      journal.steps[4].status = 'failed'
      r.state.record = record(plan.payloadHash, 1)
      r.state.onPoll = (polls) => {
        if (polls > 1) r.state.record = record(plan.payloadHash, 3)
      }
      expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
      expect(sendNames(r.sent)).toEqual(['ChunkedInputChunk', 'ChunkedInputChunk', 'ChunkedInputFinalize'])
    })

    it('finalizes without resending chunks when the live record is complete', async () => {
      const r = rig()
      const { plan, journal } = await journalWith(r, 4)
      journal.steps[4].status = 'failed'
      r.state.record = record(plan.payloadHash, 3)
      expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
      expect(sendNames(r.sent)).toEqual(['ChunkedInputFinalize'])
    })

    it('resumes in the journal domain', async () => {
      const r = rig()
      const writer = r.deps.writer as SettlementWriteService
      const chunkDomains: number[] = []
      const original = writer.chunk.bind(writer)
      vi.spyOn(writer, 'chunk').mockImplementation(((...args: Parameters<typeof original>) => {
        chunkDomains.push(args[0])
        return original(...args)
      }) as never)
      const plan = planOf(writer)
      const journal = await r.service.begin(rv(plan, { domainId: 4 }))
      journal.steps[0].status = 'published'
      journal.steps[0].hash = 'a'.repeat(64)
      r.state.record = record(plan.payloadHash, 3)
      expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
      expect(chunkDomains).toEqual([4, 4, 4])
    })

    it('restarts every step when the record expired', async () => {
      const r = rig()
      const { plan, journal } = await journalWith(r, 3)
      r.state.record = record(plan.payloadHash, 2, true)
      r.state.onPoll = (polls) => {
        // The first poll is resume's own read. After it, the restarted deploy
        // has created a fresh record that receives all chunks.
        if (polls > 1) r.state.record = record(plan.payloadHash, 3)
      }
      expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
      expect(sendNames(r.sent)[0]).toBe('ChunkedInputStart')
      expect(sendNames(r.sent)).toHaveLength(5)
    })

    it('starts over when the start and two chunks were published but no record shows for every wait read', async () => {
      const r = rig()
      const { plan, journal } = await journalWith(r, 3)
      r.state.record = null
      let readsAtFirstSend = -1
      const send = r.deps.wallet.send
      r.deps.wallet.send = async (template, signer) => {
        if (readsAtFirstSend < 0) readsAtFirstSend = r.state.polls
        return send(template, signer)
      }
      r.state.onPoll = (polls) => {
        if (polls > 4) r.state.record = record(plan.payloadHash, 3)
      }
      expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
      expect(readsAtFirstSend).toBe(1 + r.deps.recordWaitPolls)
      expect(sendNames(r.sent)).toEqual([
        'ChunkedInputStart', 'ChunkedInputChunk', 'ChunkedInputChunk', 'ChunkedInputChunk', 'ChunkedInputFinalize',
      ])
    })

    it('resumes from the record when it shows from the second read, without sending the start again', async () => {
      const r = rig()
      const { plan, journal } = await journalWith(r, 2)
      r.state.record = null
      r.state.onPoll = (polls) => {
        if (polls > 1) r.state.record = record(plan.payloadHash, 3)
      }
      let atFirstSend: { polls: number; sleeps: number } | null = null
      const send = r.deps.wallet.send
      r.deps.wallet.send = async (template, signer) => {
        atFirstSend ??= { polls: r.state.polls, sleeps: r.state.sleeps }
        return send(template, signer)
      }
      expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
      expect(atFirstSend).toEqual({ polls: 2, sleeps: 1 })
      expect(sendNames(r.sent)).toEqual(['ChunkedInputChunk', 'ChunkedInputChunk', 'ChunkedInputFinalize'])
    })

    it('starts over after one record read when no step was published', async () => {
      const r = rig()
      const { plan, journal } = await journalWith(r, 0)
      r.state.record = null
      r.state.onPoll = (polls) => {
        if (polls > 1) r.state.record = record(plan.payloadHash, 3)
      }
      expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
      expect(sendNames(r.sent)[0]).toBe('ChunkedInputStart')
      expect(r.state.sleeps).toBe(0)
    })

    it('reports a deploy as submitted when the last step was published and the record is gone', async () => {
      const r = rig()
      const { plan, journal } = await journalWith(r, 5)
      r.state.record = null
      expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
      expect(r.sent).toHaveLength(0)
      expect(r.state.polls).toBe(1)
      expect(r.state.sleeps).toBe(0)
    })

    it('refuses to resume into a plan that does not match the journal, reading and sending nothing', async () => {
      const r = rig()
      const { journal } = await journalWith(r, 2)
      const different = planOf(r.deps.writer as SettlementWriteService, false, Uint8Array.of(1, 2, 3))
      await expect(r.service.resume(journal, rvOf(journal, different))).rejects.toThrow(
        'The journal does not match the reviewed plan.'
      )
      expect(r.state.polls).toBe(0)
      expect(r.sent).toHaveLength(0)
    })

    it('waits for the record 6 reads on the live service before it starts over', () => {
      const live = createDeployService({ reads: {} as never, accounts: {} as never })
      expect((live as unknown as { deps: DeployDeps }).deps.recordWaitPolls).toBe(6)
    })

    describe('with a finalize that Settlement got after all', () => {
      const FINALIZE = 'fe'.repeat(32)

      it.each(['failed', 'approving', 'waiting'] as const)('makes no send again when it is %s in the journal', async (status) => {
        const r = rig()
        const { plan, journal } = await journalWith(r, 4)
        const [start, last] = [journal.steps[0], journal.steps[4]]
        Object.assign(last, { status, error: 'Your node does not show the send.' })
        r.state.finalize = FINALIZE
        const onUpdate = vi.fn()
        expect(await r.service.resume(journal, rvOf(journal, plan), { onUpdate })).toBe('submitted')
        expect(r.sent).toEqual([])
        expect(onUpdate).toHaveBeenCalledWith(journal)
        expect((await r.service.journal(journal.id))?.steps[4]).toMatchObject({ status: 'published', hash: FINALIZE, foundAs: FINALIZE })
        expect((await r.service.journal(journal.id))?.steps[4].error).toBeUndefined()
        const [[address, data, first, latest]] = r.state.finds
        expect([address, first, latest]).toEqual([DEPLOYER, start.hash, start.hash])
        expect(Buffer.from(data)).toEqual(r.deps.writer.finalize(1, plan).data)
      })

      it('looks for none before the start is sent, or once the finalize is published', async () => {
        const r = rig()
        const fresh = await journalWith(r, 0)
        r.state.record = record(fresh.plan.payloadHash, 3)
        r.state.onPoll = () => expect(r.state.finds).toEqual([])
        await r.service.resume(fresh.journal, rvOf(fresh.journal, fresh.plan))
        expect(r.sent).toHaveLength(5)
        r.state.onPoll = undefined
        r.state.finds = []
        r.state.record = null
        expect(await r.service.resume(fresh.journal, rvOf(fresh.journal, fresh.plan))).toBe('submitted')
        expect(r.state.finds).toEqual([])
      })

      it.each<[string, string | undefined, string, object]>([
        ['takes one that the node shows by then', FINALIZE, 'submitted', { status: 'published', hash: FINALIZE, foundAs: FINALIZE }],
        ['pays nothing where the node cannot tell', undefined, 'failed', { status: 'failed', error: expect.stringContaining('cannot tell whether the deploy is paid for already') }],
      ])('looks once more right before the send that pays, and %s', async (_name, shown, phase, last) => {
        const r = rig()
        // The last chunk and the finalize are left.
        const { plan, journal } = await journalWith(r, 3)
        r.state.record = record(plan.payloadHash, 3)
        const send = r.deps.wallet.send
        r.deps.wallet.send = async (template, signer) => {
          r.state.finalize = shown
          return send(template, signer)
        }
        expect(await r.service.resume(journal, rvOf(journal, plan))).toBe(phase)
        expect(sendNames(r.sent)).toEqual(['ChunkedInputChunk'])
        expect(r.state.sleeps).toBe(shown ? 0 : r.deps.recordWaitPolls)
        expect(journal.steps[4]).toMatchObject(last)
        expect((await r.service.journal(journal.id))?.steps[4].status).toBe(phase === 'submitted' ? 'published' : 'failed')
      })

      it('waits for a node that is about to have the last start, and pays then', async () => {
        const r = rig()
        const { plan, journal } = await journalWith(r, 4)
        // The record of an equal deploy, whose finalize is on its way.
        r.state.record = record(plan.payloadHash, 3)
        const find = r.deps.sends.find
        r.deps.sends.find = async (...args) => {
          r.state.finalize = r.state.sleeps < 2 ? undefined : null
          return find(...args)
        }
        expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
        expect([sendNames(r.sent), r.state.sleeps]).toEqual([['ChunkedInputFinalize'], 2])
      })

      it('pays once the node has the last start, but starts over only once it shows it as received', async () => {
        const r = rig()
        const { plan, journal } = await journalWith(r, 4)
        // Settlement's receive block is in the pool: the record counts it, the send does not name it yet.
        r.state.isUnpaired = true
        r.state.record = record(plan.payloadHash, 3)
        expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
        expect(sendNames(r.sent)).toEqual(['ChunkedInputFinalize'])

        const other = await journalWith(r, 4)
        other.journal.steps[4].status = 'failed'
        r.state.record = null
        await expect(r.service.resume(other.journal, rvOf(other.journal, other.plan))).rejects.toThrow('The node does not show that Settlement received')
        expect(r.sent).toHaveLength(1)
      })

      it('remembers the starts of a deploy that started over, and looks since the first one', async () => {
        const r = rig()
        const { plan, journal } = await journalWith(r, 4)
        const first = journal.steps[0].hash
        r.state.record = record(plan.payloadHash, 3, true)
        // The user rejects the new start.
        r.state.failSendAt = new Set([0])
        expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('failed')
        expect((await r.service.journal(journal.id))?.earlierStarts).toEqual([first])
        expect(journal.steps[0].hash).toBeUndefined()

        r.state.finds = []
        r.state.onPoll = () => {
          if (r.sent.length > 0) r.state.record = record(plan.payloadHash, 3)
        }
        expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
        const looks = r.state.finds.map(([, , since, latest]) => [since, latest])
        // Before it starts over, and before the send that pays.
        expect(looks[0]).toEqual([first, first])
        const second = journal.steps[0].hash
        expect(looks[looks.length - 1]).toEqual([first, second])

        // It expires once more.
        Object.assign(journal.steps[4], { status: 'failed', hash: undefined })
        r.state.onPoll = undefined
        r.state.record = record(plan.payloadHash, 3, true)
        r.state.failSendAt = new Set([r.sent.length])
        await r.service.resume(journal, rvOf(journal, plan))
        expect(journal.earlierStarts).toEqual([first, second])
      })

      it('makes no send again when the node shows it between two looks', async () => {
        const r = rig()
        const { plan, journal } = await journalWith(r, 4)
        r.state.record = record(plan.payloadHash, 3, true)
        r.deps.sends.find = vi
          .fn(async () => ({ hash: FINALIZE as string | null, start: 'received' as const }))
          .mockResolvedValueOnce({ hash: null, start: 'received' })
        expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
        expect([r.sent, journal.steps[4].hash]).toEqual([[], FINALIZE])
      })

      it('takes an upgrade that is in place for done, not for one the runtime would reject', async () => {
        const r = rig()
        const { plan, journal } = await journalWith(r, 4, true)
        r.state.contract = { view: { ...owned, sourceCodeHash: MODULE_HASH }, checked: true }
        r.state.finalize = FINALIZE
        expect(await r.service.resume(journal, rvUp(plan))).toBe('submitted')
        expect(r.sent).toEqual([])
      })

      it.each<[string, null | undefined, number]>([
        ['shows the finalize late', null, 3],
        ['is behind the start until the end', undefined, 3],
        ['is behind the start at first', undefined, 1],
      ])('makes no send again when the node %s', async (_name, before, polls) => {
        const r = rig()
        const { plan, journal } = await journalWith(r, 4)
        journal.steps[4].status = 'failed'
        r.state.finalize = before
        // The finalize has taken the record away, so the node never shows one.
        r.deps.sleep = async () => {
          if (++r.state.sleeps === polls) r.state.finalize = FINALIZE
        }
        const onUpdate = vi.fn()
        expect(await r.service.resume(journal, rvOf(journal, plan), { onUpdate })).toBe('submitted')
        expect([r.sent, r.state.sleeps, journal.steps[4].hash]).toEqual([[], polls, FINALIZE])
        expect(onUpdate).toHaveBeenLastCalledWith(journal)
      })

      it('does not start over on a node that does not show the start as received', async () => {
        const r = rig()
        const { plan, journal } = await journalWith(r, 4)
        journal.steps[4].status = 'failed'
        const hashes = journal.steps.map((s) => s.hash)
        r.state.finalize = undefined
        await expect(r.service.resume(journal, rvOf(journal, plan))).rejects.toThrow(
          'The node does not show that Settlement received the last start of this deploy'
        )
        expect([r.sent, r.state.sleeps]).toEqual([[], r.deps.recordWaitPolls])
        expect(journal.steps.map((s) => s.hash)).toEqual(hashes)
        // It does once the node shows the start with no record and no finalize.
        r.state.finalize = null
        r.state.onPoll = () => {
          if (r.sent.length > 0) r.state.record = record(plan.payloadHash, 3)
        }
        expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
        expect(sendNames(r.sent)[0]).toBe('ChunkedInputStart')
      })

      it.each<[string, boolean, null | undefined]>([
        ['with an expired record', true, undefined],
        ['that falls behind while it waits', false, null],
      ])('does not start over on a node %s that cannot tell', async (_name, isExpired, before) => {
        const r = rig()
        const { plan, journal } = await journalWith(r, 4)
        journal.steps[4].status = 'failed'
        r.state.record = isExpired ? record(plan.payloadHash, 3, true) : null
        r.state.finalize = before
        r.deps.sleep = async () => {
          r.state.finalize = undefined
        }
        await expect(r.service.resume(journal, rvOf(journal, plan))).rejects.toThrow('The node does not show that Settlement received')
        expect([r.sent, journal.earlierStarts]).toEqual([[], undefined])
      })

      it('starts over when the node shows the start while it waits, and no finalize', async () => {
        const r = rig()
        const { plan, journal } = await journalWith(r, 4)
        journal.steps[4].status = 'failed'
        r.state.finalize = undefined
        r.deps.sleep = async () => {
          if (++r.state.sleeps === 2) r.state.finalize = null
        }
        r.state.onPoll = () => {
          if (r.sent.length > 0) r.state.record = record(plan.payloadHash, 3)
        }
        expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
        expect(r.sent).toHaveLength(5)
      })

      it('gives the finished journal to whoever shows it, and stores nothing itself', async () => {
        const r = rig()
        const { plan, journal } = await journalWith(r, 4)
        const last = journal.steps[4]
        Object.assign(last, { status: 'failed', error: 'late' })
        await r.service.save(journal)
        for (const none of [null, undefined]) {
          r.state.finalize = none
          expect(await r.service.finishedLate(journal, rvOf(journal, plan))).toBeNull()
        }
        r.state.finalize = FINALIZE
        const finished = await r.service.finishedLate(journal, rvOf(journal, plan))
        expect(finished?.steps[4]).toMatchObject({ status: 'published', hash: FINALIZE, foundAs: FINALIZE })
        expect(finished?.steps[4].error).toBeUndefined()
        expect([last.status, (await r.service.journal(journal.id))?.steps[4].status]).toEqual(['failed', 'failed'])
      })

      it('sends nothing when it cannot be looked for', async () => {
        const r = rig()
        const { plan, journal } = await journalWith(r, 4)
        r.deps.sends.find = async () => {
          throw new Error('The node does not answer.')
        }
        await expect(r.service.resume(journal, rvOf(journal, plan))).rejects.toThrow('The node does not answer.')
        expect(r.sent).toEqual([])
      })
    })

    it('continues no upgrade that the runtime would reject by now', async () => {
      const r = rig()
      const plan = planOf(r.deps.writer as SettlementWriteService, true)
      const journal = await r.service.begin(rvUp(plan))
      r.state.contract = { view: { ...owned, sourceCodeHash: MODULE_HASH }, checked: true }
      await expect(r.service.resume(journal, rvUp(plan))).rejects.toThrow('The contract already runs this module. The upgrade would be rejected and its fee kept.')
      expect(r.sent).toEqual([])
      r.state.contract = { view: owned, checked: true }
      r.state.record = record(plan.payloadHash, 3)
      expect(await r.service.resume(journal, rvUp(plan))).toBe('submitted')
      expect(r.state.contractReads).toEqual([[1, '11'.repeat(32)], [1, '11'.repeat(32)]])
    })

    describe('the search of the live service for a send', () => {
      const [START, DATA] = ['5a'.repeat(32), Uint8Array.from([1, 2, 3])]
      const status = (code: number) => ({ data: Buffer.from([0, 0, 0, 0, 0, 0, 0, code]) })
      const block = (height: number, over: Record<string, unknown> = {}) => ({
        hash: Hash.parse(height.toString(16).padStart(64, '0')), height, toAddress: SETTLEMENT_ADDRESS, data: Buffer.from(DATA), ...over,
      })
      const other = (height: number) => block(height, { data: Buffer.from([9]) })

      const received = (height: number) => ({ height, pairedAccountBlock: status(1) })
      const LATER = '6b'.repeat(32)
      /** Searches the account's `blocks`, whose start has height 10. Gives the height found and the pages read. */
      async function search(blocks: { height: number }[], start: unknown = received(10), later?: unknown) {
        const pages: unknown[][] = []
        const ledger = {
          getAccountBlockByHash: vi.fn(async (hash: Hash) => (hash.toString() === LATER ? later : start)),
          getAccountBlocksByHeight: async (address: Address, height: number, count: number) => {
            pages.push([address.toString(), height, count])
            return { list: blocks.filter((b) => b.height >= height && b.height < height + count) }
          },
        }
        vi.spyOn(ZenonService, 'getInstance').mockReturnValue({ ensureInitialized: async () => undefined, getZenon: () => ({ ledger }) } as never)
        const live = createDeployService({ reads: {} as never, accounts: {} as never }) as unknown as { deps: DeployDeps }
        const { hash, start: shown } = await live.deps.sends.find(DEPLOYER, DATA, START, later === undefined ? START : LATER)
        expect(ledger.getAccountBlockByHash.mock.calls.toString()).toBe(later === undefined ? START : `${START},${LATER}`)
        return { found: hash && parseInt(hash, 16), start: shown, pages }
      }

      it('takes one that is on its way or was taken, and no other', async () => {
        expect((await search([other(11), block(12), other(13)])).found).toBe(12)
        expect((await search([block(11, { pairedAccountBlock: status(2) }), block(12, { pairedAccountBlock: status(1) })])).found).toBe(12)
        expect((await search([block(11, { pairedAccountBlock: status(2) })])).found).toBeNull()
        expect((await search([block(11, { toAddress: Address.parse(DEPLOYER) })])).found).toBeNull()
      })

      it('says what the node shows of the last start, and looks since the first one', async () => {
        const pages = [[DEPLOYER, 11, 50]]
        expect(await search([block(12)], received(10))).toEqual({ found: 12, start: 'received', pages })
        expect(await search([block(12)], { height: 10 })).toEqual({ found: 12, start: 'sent', pages })
        expect(await search([], { height: 10 }, received(20))).toEqual({ found: null, start: 'received', pages })
        expect(await search([], received(10), { height: 20 })).toEqual({ found: null, start: 'sent', pages })
        for (const [first, last] of [[null, undefined], [received(10), null], [null, received(20)]]) {
          expect(await search([block(12)], first, last)).toEqual({ found: null, start: 'missing', pages: [] })
        }
      })

      it('reads the blocks since the start, a page at a time', async () => {
        const blocks = Array.from({ length: 70 }, (_, i) => other(i + 1))
        const pages = [[DEPLOYER, 11, 50], [DEPLOYER, 61, 50]]
        expect(await search([block(9), ...blocks, block(71)])).toMatchObject({ found: 71, pages })
        expect(await search(blocks)).toMatchObject({ found: null, pages })
      })
    })
  })

  describe('the reviewed plan', () => {
    const begun = async () => {
      const r = rig()
      const plan = planOf(r.deps.writer as SettlementWriteService)
      const journal = await r.service.begin(rv(plan))
      return { r, plan, journal }
    }

    it('matches its own journal, with progress, another fee or another plasma limit', async () => {
      const { r, plan, journal } = await begun()
      journal.steps[0].status = 'published'
      journal.steps[0].hash = 'ab'
      journal.fee = '1'
      journal.plasmaLimit = '1'
      expect(r.service.matches(journal, rv(plan))).toBe(true)
    })

    it('matches a deploy journal with no policy and no owner', async () => {
      const { r, plan, journal } = await begun()
      delete journal.policy
      delete journal.owner
      expect(r.service.matches(journal, rv(plan))).toBe(true)
    })

    it('does not match when any compared field changes', async () => {
      const { r, plan, journal } = await begun()
      const changed: [string, (j: DeployJournal) => void][] = [
        ['kind', (j) => (j.kind = 'upgrade')],
        ['domain', (j) => (j.domainId = 2)],
        ['deployer', (j) => (j.deployer = 'z1other')],
        ['code hash', (j) => (j.codeHash = '00')],
        ['payload hash', (j) => (j.payloadHash = '00')],
        ['id', (j) => (j.id = 'x')],
        ['size', (j) => (j.totalSize = 1)],
        ['chunk count', (j) => (j.chunkCount = 9)],
        ['contract id', (j) => (j.contractId = '22'.repeat(32))],
        ['policy', (j) => (j.policy = 'OWNER_UPGRADEABLE')],
        ['owner', (j) => (j.owner = 'z1other')],
        ['step id', (j) => (j.steps[1].id = 'chunk-9')],
        ['step kind', (j) => (j.steps[1].kind = 'finalize')],
        ['step index', (j) => (j.steps[1].index = 7)],
        ['step status', (j) => (j.steps[1].status = 'bogus' as never)],
        ['a missing step', (j) => j.steps.pop()],
        ['an extra step', (j) => j.steps.push({ ...j.steps[1] })],
      ]
      for (const [name, edit] of changed) {
        const copy = structuredClone(journal)
        edit(copy)
        expect(r.service.matches(copy, rv(plan)), name).toBe(false)
      }
    })

    it('does not match an upgrade journal that carries a policy', async () => {
      const r = rig()
      const plan = planOf(r.deps.writer as SettlementWriteService, true)
      const journal = await r.service.begin(rvUp(plan))
      expect(r.service.matches(journal, rvUp(plan))).toBe(true)
      journal.policy = 'IMMUTABLE'
      expect(r.service.matches(journal, rvUp(plan))).toBe(false)
    })

    it('builds the start from the reviewed plan, not from the journal', async () => {
      const { r, plan, journal } = await begun()
      journal.plasmaLimit = '1'
      r.state.record = record(plan.payloadHash, 3)
      await r.service.run(journal, rv(plan))
      expect(Buffer.from(r.sent[0].data).toString('hex')).toContain(PLASMA_LIMIT.toString(16).padStart(64, '0'))
    })

    it('refuses to resume over a live record with a higher plasma limit and sends nothing', async () => {
      const { r, plan, journal } = await begun()
      r.state.record = { ...record(plan.payloadHash, 1), plasmaLimit: Number(PLASMA_LIMIT) + 1, expiresAtHeight: 777 }
      await expect(r.service.resume(journal, rv(plan))).rejects.toThrow(
        /plasma limit 100000001, above the domain's maxInputGas 100000000.*height 777/
      )
      expect(r.sent).toEqual([])
    })
  })

  describe('refusalReason', () => {
    const setup = async () => {
      const r = rig()
      const plan = planOf(r.deps.writer as SettlementWriteService)
      const reviewed = rv(plan)
      r.state.record = record(plan.payloadHash, 3)
      return { r, plan, reviewed }
    }
    const prefix = 'Settlement refused the finalize. '

    it('names an unregistered domain', async () => {
      const { r, reviewed } = await setup()
      r.state.domain = null
      expect(await r.service.refusalReason(reviewed)).toBe(`${prefix}Domain 1 is not registered.`)
    })

    it('names a submit pause in force, global or the domain\'s, before a paused status', async () => {
      const { r, reviewed } = await setup()
      r.state.domain = { status: settlement.DomainStatus.PAUSED, runtimeConfig: DOMAIN_CONFIG }
      r.state.pause = { global: { submitPaused: true, submitEndHeight: 500 }, domains: [] }
      expect(await r.service.refusalReason(reviewed)).toBe(`${prefix}Batch submission is paused for this domain.`)
      r.state.pause = { global: null, domains: [{ domainId: 1, submitPaused: true, submitEndHeight: 500 }] }
      expect(await r.service.refusalReason(reviewed)).toBe(`${prefix}Batch submission is paused for this domain.`)
    })

    it('lets a lapsed domain submit pause fall through to the paused status', async () => {
      const { r, reviewed } = await setup()
      r.state.domain = { status: settlement.DomainStatus.PAUSED, runtimeConfig: DOMAIN_CONFIG }
      r.state.pause = { global: null, domains: [{ domainId: 1, submitPaused: true, submitEndHeight: 90 }] }
      expect(await r.service.refusalReason(reviewed)).toBe(`${prefix}Domain 1 is paused.`)
    })

    it('does not name the size when it equals the domain\'s maxChunkedPayload', async () => {
      const { r, plan, reviewed } = await setup()
      r.state.record = { ...record(plan.payloadHash, 3), totalSize: 262_144 }
      expect(await r.service.refusalReason(reviewed)).toBe(
        `${prefix}The console found no cause in the domain, its pauses, the L1 record or the price.`
      )
    })

    it('lets a lapsed submit pause fall through to the paused status', async () => {
      const { r, reviewed } = await setup()
      r.state.domain = { status: settlement.DomainStatus.PAUSED, runtimeConfig: DOMAIN_CONFIG }
      r.state.pause = { global: { submitPaused: true, submitEndHeight: 90 }, domains: [] }
      expect(await r.service.refusalReason(reviewed)).toBe(`${prefix}Domain 1 is paused.`)
    })

    it('names an expired or missing record', async () => {
      const { r, plan, reviewed } = await setup()
      r.state.record = record(plan.payloadHash, 3, true)
      expect(await r.service.refusalReason(reviewed)).toBe(`${prefix}The L1 record of this deploy expired.`)
      r.state.record = null
      expect(await r.service.refusalReason(reviewed)).toBe(`${prefix}The L1 record of this deploy expired.`)
    })

    it('names a plasma limit above the domain\'s, then a size above its limit', async () => {
      const { r, plan, reviewed } = await setup()
      r.state.record = { ...record(plan.payloadHash, 3), plasmaLimit: Number(PLASMA_LIMIT) + 1 }
      expect(await r.service.refusalReason(reviewed)).toBe(
        `${prefix}The deploy started with plasma limit 100000001, above the domain's maxInputGas 100000000.`
      )
      r.state.record = { ...record(plan.payloadHash, 3), totalSize: 300_000 }
      expect(await r.service.refusalReason(reviewed)).toBe(
        `${prefix}The payload is 300000 bytes, above the domain's maxChunkedPayload 262144.`
      )
    })

    it('names a price that changed', async () => {
      const { r, plan, reviewed } = await setup()
      r.state.periphery = { znnPerByteOfPayload: 200n }
      expect(await r.service.refusalReason(reviewed)).toBe(
        `${prefix}The payload price changed: the finalize carried ${plan.fee} base units of ZNN, and Settlement now charges ${plan.totalSize * 200n}.`
      )
    })

    it('says it found no cause when every read is consistent', async () => {
      const { r, reviewed } = await setup()
      expect(await r.service.refusalReason(reviewed)).toBe(
        `${prefix}The console found no cause in the domain, its pauses, the L1 record or the price.`
      )
    })
  })
})
