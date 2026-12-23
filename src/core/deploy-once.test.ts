import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Address, Zenon, settlement } from 'znn-typescript-sdk'
import { encodeDeployCall } from 'zeno-client'
import { SettlementModel } from '../../test/settlement-model'
import { createDeployService, journalId } from './deploy-service'
import type { DeployDeps, DeployJournal, ReviewedPlan } from './deploy-service'
import { SettlementWriteService } from './settlement-write-service'
import { ZenonService } from './zenon-service'

const DEPLOYER = 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp'
const HISTORIES = 400

/** Numbers from 0 to 1 that are the same for each run of a seed. */
const numbersOf = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t ^= t + Math.imul(t ^ (t >>> 7), 61 | t)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

describe('a deploy whose node, wallet and user do as they like', () => {
  let reviewed: ReviewedPlan
  let writer: DeployDeps['writer']

  beforeAll(() => {
    Zenon.setChainID(1)
    const live = new SettlementWriteService({ getZenon: () => Zenon.getInstance(), ensureInitialized: async () => undefined })
    const owner = Address.fromCore(Buffer.alloc(20))
    const payload = encodeDeployCall({ upgradePolicy: settlement.UpgradePolicy.IMMUTABLE, owner }, new Uint8Array(40_000))
    const plan = live.planChunkedInput(payload, 100n, 1_000_000)
    reviewed = {
      mode: 'deploy', domainId: 1, deployer: DEPLOYER, upgradeContractId: null, codeHash: 'cc'.repeat(32),
      policy: 'IMMUTABLE', owner: owner.toString(), plasmaLimit: 100_000_000n, plan,
    }
    // They are the same in every history, and hashing the chunks takes most of the time.
    const [start, finalize] = [live.start(1, plan, reviewed.plasmaLimit), live.finalize(1, plan)]
    const chunks = Array.from({ length: plan.chunkCount }, (_, i) => live.chunk(1, plan, i))
    writer = { start: () => start, chunk: (_domainId, _plan, i) => chunks[i], finalize: () => finalize }
  })
  afterEach(() => vi.restoreAllMocks())

  /** One history: up to twelve tries under trouble, then an up-to-date node and a willing user. */
  async function play(seed: number) {
    const next = numbersOf(seed)
    const l1 = new SettlementModel()
    let lag = 0
    let isCalm = false
    const node = l1.node(() => lag)
    const chance = (of: number) => !isCalm && next() < of
    /** Up to date, a little behind, or from before the deploy. */
    const pickNode = () => {
      const kind = next()
      lag = kind < 0.5 ? 0 : kind < 0.8 ? Math.floor(next() * 14) : l1.views.length
    }
    const read = async <T>(answer: () => Promise<T>): Promise<T> => {
      if (chance(0.12)) l1.tick()
      if (chance(0.05)) pickNode()
      if (chance(0.02)) throw new Error('The node does not answer.')
      return answer()
    }
    const ledger = {
      getAccountBlockByHash: (hash: never) => read(() => node.ledger.getAccountBlockByHash(hash)),
      getAccountBlocksByHeight: (address: never, height: number, count: number) =>
        read(() => node.ledger.getAccountBlocksByHeight(address, height, count)),
    }
    vi.spyOn(ZenonService, 'getInstance').mockReturnValue({ ensureInitialized: async () => undefined, getZenon: () => ({ ledger }) } as never)

    const reads = {
      getChunkedInputRecord: () => read(node.record),
      getPauseState: async () => ({ global: null, domains: [] }),
      getFrontierHeight: async () => 1,
    }
    const service = createDeployService({ reads: reads as never, accounts: {} as never })
    const stored = new Map<string, unknown>()
    Object.assign((service as unknown as { deps: DeployDeps }).deps, {
      writer,
      storage: {
        get: async (key: string) => structuredClone(stored.get(key)) ?? null,
        set: async (key: string, value: unknown) => void stored.set(key, structuredClone(value)),
      },
      sleep: async () => l1.tick(),
      wallet: {
        send: async (template: { data: Uint8Array }) => {
          if (chance(0.06)) throw new Error('The user refuses.')
          const { hash } = l1.publish(template)
          l1.tick(isCalm ? 1 : Math.floor(next() * 3))
          if (chance(0.06) || !node.shows(hash)) throw new Error('Your node does not show the send.')
          return { hash }
        },
      },
    })

    const id = journalId(1, DEPLOYER, reviewed.plan.payloadHash.toString())
    for (let tries = 0; tries < 17; tries++) {
      if (tries === 12) {
        isCalm = true
        lag = 0
        l1.tick(3)
      }
      if (chance(0.5)) pickNode()
      if (chance(0.15)) l1.expire()
      const journal: DeployJournal = (await service.journal(id)) ?? (await service.begin(reviewed))
      const phase = await service.resume(journal, reviewed).catch(() => 'failed')
      l1.tick(3)
      if (phase !== 'submitted') continue
      const last = journal.steps[journal.steps.length - 1]
      const wasRefused = (await l1.node(() => 0).ledger.getAccountBlocksByHeight(null, 1, 999)).list
        .some((b) => b.hash.toString() === last.hash && b.pairedAccountBlock?.data[7] === 2)
      if (!wasRefused) return { paid: l1.paid, isDone: true }
      // As the page does with a finalize that Settlement refused.
      Object.assign(last, { status: 'failed', error: 'refused' })
      await service.save(journal)
    }
    return { paid: l1.paid, isDone: false }
  }

  it(`gets through and is paid once, in ${HISTORIES} random histories`, async () => {
    for (let seed = 1; seed <= HISTORIES; seed++) {
      expect({ seed, ...(await play(seed)) }).toEqual({ seed, paid: 1, isDone: true })
    }
  })
})
