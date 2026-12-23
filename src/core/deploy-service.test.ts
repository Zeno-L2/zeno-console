import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Address, Hash, SettlementContract, Zenon, settlement } from 'znn-typescript-sdk'
import type { AccountBlockTemplate, SettlementChunkedInputRecord } from 'znn-typescript-sdk'
import { WASM_DEPLOYER, encodeDeployCall, encodeUpgradeCall, sha3 } from 'zeno-client'
import { DeployService, STORAGE_KEY_DEPLOY_JOURNALS, createDeployService, journalId } from './deploy-service'
import type { DeployDeps, DeployJournal, ReviewedPlan } from './deploy-service'
import { SettlementWriteService } from './settlement-write-service'
import { StubProvider } from './stub-provider'
import { SignerMismatchError, WalletError } from './wallet-provider'
import { WalletProviderService } from './wallet-provider-service'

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
  }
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

    it.each([
      ['while its inputs are paused', 'ACTIVE', 499, ['Inputs are paused for domain 1, until height 500 at the latest.']],
      ['while its inputs and its status are paused', 'PAUSED', 499, ['Inputs are paused for domain 1, until height 500 at the latest.']],
      ['while its status is paused, the pause of its inputs being over', 'PAUSED', 500, ['Domain 1 is paused.']],
      ['no more once the pause of its inputs is over', 'ACTIVE', 500, []],
    ] as const)('blocks a domain %s', async (_name, name, frontier, messages) => {
      const r = rig()
      const status = settlement.DomainStatus[name]
      const own = { domainId: 1, status, submitPaused: true, submitEndHeight: 500 }
      r.state.domain = { status, runtimeConfig: DOMAIN_CONFIG }
      r.state.pause = { global: null, domains: [own] }
      r.state.frontier = frontier
      const problems = await r.service.preflight({ domainId: 1, deployer: DEPLOYER, fee: 1n })
      expect(problems).toEqual(messages.map((message) => ({ kind: 'domainPaused', message })))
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

    it.each([
      ['inputs', { submitPaused: true, submitEndHeight: 500 }, 'Inputs are paused for domain 1, until height 500 at the latest.'],
      ['status', { status: settlement.DomainStatus.PAUSED, submitPaused: false, submitEndHeight: 0 }, 'Domain 1 is paused.'],
    ])('asks the wallet for nothing more once a pause of the %s begins, and continues after it', async (_what, pause, message) => {
      const r = rig()
      const { plan, journal } = await start(r)
      r.state.record = record(plan.payloadHash, 3)
      const send = r.deps.wallet.send
      r.deps.wallet.send = async (template, signer) => {
        const reply = await send(template, signer)
        if (r.sent.length === 2) r.state.pause = { global: null, domains: [{ domainId: 1, ...pause }] }
        return reply
      }
      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('failed')
      expect(r.sent).toHaveLength(2)
      const [stored] = await r.service.journals()
      expect(stored.steps.map((s) => s.status)).toEqual(['published', 'published', 'failed', 'waiting', 'waiting'])
      expect(stored.steps[2].error).toBe(message)

      r.state.pause = { global: null, domains: [] }
      expect(await r.service.run(journal, rvOf(journal, plan))).toBe('submitted')
      expect(r.sent).toHaveLength(5)
    })

    describe('when a pause begins while chunks are on their way', () => {
      const PAUSE = { global: { submitPaused: true, submitEndHeight: 500 }, domains: [] }
      const steps = (journal: DeployJournal) => journal.steps.map((s) => s.status)

      it('sends the chunks again that Settlement refused under it, with the first retry', async () => {
        const r = rig()
        const { plan, journal } = await start(r)
        // Settlement has the first chunk when the pause begins, and not the second.
        r.state.record = record(plan.payloadHash, 1)
        const send = r.deps.wallet.send
        r.deps.wallet.send = async (template, signer) => {
          const reply = await send(template, signer)
          if (r.sent.length === 3) r.state.pause = PAUSE
          if (r.sent.length === 5) r.state.record = record(plan.payloadHash, 3)
          return reply
        }
        expect(await r.service.run(journal, rvOf(journal, plan))).toBe('failed')
        expect(r.sent).toHaveLength(3)
        const [stored] = await r.service.journals()
        expect(steps(stored)).toEqual(['published', 'published', 'failed', 'waiting', 'waiting'])
        expect(stored.steps[2]).toMatchObject({ error: expect.stringContaining('Inputs are paused') })
        expect(stored.steps[2].hash).toBeUndefined()

        r.state.pause = { global: null, domains: [] }
        expect(await r.service.resume(journal, rvOf(journal, plan))).toBe('submitted')
        expect(sendNames(r.sent.slice(3))).toEqual(['ChunkedInputChunk', 'ChunkedInputChunk', 'ChunkedInputFinalize'])
        expect(r.state.sleeps).toBe(0)
      })

      it('names it instead of waiting for them', async () => {
        const r = rig()
        const { plan, journal } = await start(r)
        for (const step of journal.steps.slice(0, 4)) step.status = 'published'
        r.state.record = record(plan.payloadHash, 2)
        r.deps.sleep = async () => {
          r.state.sleeps++
          r.state.pause = PAUSE
        }
        expect(await r.service.run(journal, rvOf(journal, plan))).toBe('failed')
        expect(r.state.sleeps).toBe(1)
        expect(steps(journal)).toEqual(['published', 'published', 'published', 'failed', 'waiting'])
        expect(journal.steps[3].error).toContain('Inputs are paused')
      })

      it('takes none back that Settlement has, and none of them before it has the start', async () => {
        const r = rig()
        const { plan, journal } = await start(r)
        for (const step of journal.steps.slice(0, 4)) step.status = 'published'
        r.state.pause = PAUSE
        r.state.record = record(plan.payloadHash, 3)
        expect(await r.service.run(structuredClone(journal), rvOf(journal, plan))).toBe('failed')
        expect(steps((await r.service.journals())[0])).toEqual(['published', 'published', 'published', 'published', 'failed'])
        r.state.record = null
        expect(await r.service.run(journal, rvOf(journal, plan))).toBe('failed')
        expect(steps(journal)).toEqual(['published', 'failed', 'waiting', 'waiting', 'waiting'])
        expect(r.state.sleeps).toBe(0)
      })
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
      expect(await r.service.refusalReason(reviewed)).toBe(`${prefix}Inputs and batches are paused for this domain.`)
      r.state.pause = { global: null, domains: [{ domainId: 1, submitPaused: true, submitEndHeight: 500 }] }
      expect(await r.service.refusalReason(reviewed)).toBe(`${prefix}Inputs and batches are paused for this domain.`)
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
