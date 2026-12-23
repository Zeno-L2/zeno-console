import { Hash, settlement } from 'znn-typescript-sdk'
import type { SettlementChunkedInputRecord, SettlementPauseInfo } from 'znn-typescript-sdk'
import { storageService } from './storage/storage-service'
import type { StorageAdapter } from '../types/index'
import { SettlementWriteService } from './settlement-write-service'
import { inForce } from './pause'
import { WalletError } from './wallet-provider'
import type { WalletProviderService } from './wallet-provider-service'
import { lazyWallet } from './wallet-loader'
import type { AccountBlockTemplate } from 'znn-typescript-sdk'

export const STORAGE_KEY_DEPLOY_JOURNALS = 'zeno-chunked-input-journals'

export type UpgradePolicyName = 'IMMUTABLE' | 'OWNER_UPGRADEABLE'

export type StepKind = 'start' | 'chunk' | 'finalize'
/** `approving` is the wallet prompt, `published` means the wallet returned a block hash. */
export type StepStatus = 'waiting' | 'approving' | 'published' | 'failed'

export interface DeployStep {
  id: string
  kind: StepKind
  /** The chunk index, for a chunk step. */
  index?: number
  status: StepStatus
  /** The published account block hash. */
  hash?: string
  error?: string
}

/**
 * The record of one deploy or upgrade, kept in storage so a reload can
 * resume it. It holds hashes and sizes, never the module itself.
 */
export interface DeployJournal {
  id: string
  kind: 'deploy' | 'upgrade'
  domainId: number
  deployer: string
  /** `SHA3-256` of the module, hex. */
  codeHash: string
  /** `SHA3-256` of the WASM_DEPLOYER payload, hex: the chunked-input record key. */
  payloadHash: string
  /** The start's plasma limit, as a decimal string. */
  plasmaLimit: string
  totalSize: number
  chunkCount: number
  /** ZNN attached to the finalize, as a decimal string of base units. */
  fee: string
  /** The contract being upgraded. */
  contractId?: string
  /** A deploy's upgrade policy, as encoded. */
  policy?: UpgradePolicyName
  /** A deploy's owner address, as encoded. */
  owner?: string
  createdAt: number
  steps: DeployStep[]
}

/** What the user reviewed. Every deploy block is built from it. */
export interface ReviewedPlan {
  mode: 'deploy' | 'upgrade'
  domainId: number
  deployer: string
  /** The contract an upgrade replaces; null for a deploy. */
  upgradeContractId: string | null
  /** SHA3-256 of the module, hex. */
  codeHash: string
  /** A deploy's upgrade policy and owner, as encoded; else null. */
  policy: UpgradePolicyName | null
  owner: string | null
  /** The start's plasma limit: the domain's maxInputGas at review. */
  plasmaLimit: bigint
  plan: settlement.ChunkedInputPlan
}

export type PreflightProblemKind = 'peripheryUnset' | 'domainPaused' | 'insufficientZnn' | 'unknownDomain'

export interface PreflightProblem {
  kind: PreflightProblemKind
  message: string
}

export type DeployPhase = 'idle' | 'sending' | 'waitingForChunks' | 'submitted' | 'failed'

export interface DeployReads {
  getDomain(domainId: number): Promise<{ status: number; runtimeConfig: Uint8Array } | null>
  getPauseState(): Promise<SettlementPauseInfo>
  getFrontierHeight(): Promise<number>
  getPeripheryConfig(): Promise<{ znnPerByteOfPayload: bigint } | null>
  getChunkedInputRecord(
    domainId: number,
    caller: string,
    payloadHash: Hash
  ): Promise<SettlementChunkedInputRecord | null>
}

export interface DeployAccounts {
  getBalance(address: string): Promise<bigint>
}

export interface DeployDeps {
  reads: DeployReads
  accounts: DeployAccounts
  writer: Pick<SettlementWriteService, 'start' | 'chunk' | 'finalize'>
  wallet: Pick<WalletProviderService, 'send'>
  storage: StorageAdapter
  sleep: (ms: number) => Promise<void>
  /** Milliseconds between chunked-input record polls while waiting for chunks. */
  pollIntervalMs: number
  /** Polls before giving up on the chunks. */
  maxPolls: number
  /** Reads of a missing record before resume starts the deploy over. */
  recordWaitPolls: number
}

/** What is left of an unfinished deploy. */
export interface DeployRest {
  /** Its sends that are published. */
  made: number
  /** The sends that `resume` makes, and with an `unseen` record the most it can make. */
  left: number
  /**
   * `rest`: those not published. `chunks`: every chunk again too, because Settlement lacks one.
   * `expired`: all of them, because the L1 record has expired. `unseen`: the node shows no
   * record, so all of them unless it does after a short wait.
   */
  why: 'rest' | 'chunks' | 'expired' | 'unseen'
}

export interface RunOptions {
  /** Called with the journal after every step change. */
  onUpdate?: (journal: DeployJournal) => void
}

export const journalId = (domainId: number, deployer: string, payloadHash: string) =>
  `${domainId}:${deployer}:${payloadHash}`

/** Every chunk is published, but Settlement has not received them all. The record does not say which one it lacks. */
const lacksChunk = (journal: DeployJournal, record: SettlementChunkedInputRecord): boolean =>
  record.receivedCount < journal.chunkCount && journal.steps.every((s) => s.kind !== 'chunk' || s.status === 'published')

/** The send steps of a plan, in order. */
function stepsFor(chunkCount: number): DeployStep[] {
  const steps: DeployStep[] = [{ id: 'start', kind: 'start', status: 'waiting' }]
  for (let i = 0; i < chunkCount; i++) {
    steps.push({ id: `chunk-${i}`, kind: 'chunk', index: i, status: 'waiting' })
  }
  steps.push({ id: 'finalize', kind: 'finalize', status: 'waiting' })
  return steps
}

export class DeployService {
  constructor(private readonly deps: DeployDeps) {}

  // --- Preflight ---

  /** What blocks a deploy before any send. An empty list means go. */
  async preflight(input: { domainId: number; deployer: string; fee: bigint }): Promise<PreflightProblem[]> {
    const problems: PreflightProblem[] = []
    const [domain, periphery, balance] = await Promise.all([
      this.deps.reads.getDomain(input.domainId),
      this.deps.reads.getPeripheryConfig(),
      this.deps.accounts.getBalance(input.deployer),
    ])
    if (!domain) {
      problems.push({ kind: 'unknownDomain', message: `Domain ${input.domainId} is not registered.` })
    } else if (domain.status === settlement.DomainStatus.PAUSED) {
      problems.push({ kind: 'domainPaused', message: `Domain ${input.domainId} is paused.` })
    }
    if (!periphery) {
      problems.push({
        kind: 'peripheryUnset',
        message: 'The payload price is not set yet, so Settlement rejects every deploy until the administrator sets it.',
      })
    }
    if (balance < input.fee) {
      problems.push({
        kind: 'insufficientZnn',
        message: 'The account does not hold enough ZNN for the payload fee.',
      })
    }
    return problems
  }

  // --- Journals ---

  async journals(): Promise<DeployJournal[]> {
    const stored = await this.deps.storage.get<Record<string, DeployJournal>>(STORAGE_KEY_DEPLOY_JOURNALS)
    return Object.values(stored ?? {}).sort((a, b) => b.createdAt - a.createdAt)
  }

  async journal(id: string): Promise<DeployJournal | null> {
    const stored = await this.deps.storage.get<Record<string, DeployJournal>>(STORAGE_KEY_DEPLOY_JOURNALS)
    return stored?.[id] ?? null
  }

  async save(journal: DeployJournal): Promise<void> {
    const stored = (await this.deps.storage.get<Record<string, DeployJournal>>(STORAGE_KEY_DEPLOY_JOURNALS)) ?? {}
    stored[journal.id] = journal
    await this.deps.storage.set(STORAGE_KEY_DEPLOY_JOURNALS, stored)
  }

  async remove(id: string): Promise<void> {
    const stored = (await this.deps.storage.get<Record<string, DeployJournal>>(STORAGE_KEY_DEPLOY_JOURNALS)) ?? {}
    delete stored[id]
    await this.deps.storage.set(STORAGE_KEY_DEPLOY_JOURNALS, stored)
  }

  /** A fresh journal for `reviewed`, saved and ready to run. */
  async begin(reviewed: ReviewedPlan): Promise<DeployJournal> {
    const payloadHash = reviewed.plan.payloadHash.toString()
    const journal: DeployJournal = {
      id: journalId(reviewed.domainId, reviewed.deployer, payloadHash),
      kind: reviewed.mode,
      domainId: reviewed.domainId,
      deployer: reviewed.deployer,
      codeHash: reviewed.codeHash,
      payloadHash,
      plasmaLimit: reviewed.plasmaLimit.toString(),
      totalSize: Number(reviewed.plan.totalSize),
      chunkCount: reviewed.plan.chunkCount,
      fee: reviewed.plan.fee.toString(),
      contractId: reviewed.upgradeContractId ?? undefined,
      policy: reviewed.policy ?? undefined,
      owner: reviewed.owner ?? undefined,
      createdAt: Date.now(),
      steps: stepsFor(reviewed.plan.chunkCount),
    }
    await this.save(journal)
    return journal
  }

  /**
   * True when every field of `journal` but its step progress, fee and
   * plasma limit equals `reviewed`. A deploy journal with no policy or
   * owner matches, because its payload hash already binds both.
   */
  matches(journal: DeployJournal, reviewed: ReviewedPlan): boolean {
    const payloadHash = reviewed.plan.payloadHash.toString()
    const expected = stepsFor(reviewed.plan.chunkCount)
    const statuses: StepStatus[] = ['waiting', 'approving', 'published', 'failed']
    const optional = (stored: string | undefined, wanted: string | null) =>
      reviewed.mode === 'deploy' ? stored === undefined || stored === wanted : stored === undefined
    return (
      journal.id === journalId(reviewed.domainId, reviewed.deployer, payloadHash) &&
      journal.kind === reviewed.mode &&
      journal.domainId === reviewed.domainId &&
      journal.deployer === reviewed.deployer &&
      journal.codeHash === reviewed.codeHash &&
      journal.payloadHash === payloadHash &&
      journal.totalSize === Number(reviewed.plan.totalSize) &&
      journal.chunkCount === reviewed.plan.chunkCount &&
      (journal.contractId ?? null) === reviewed.upgradeContractId &&
      optional(journal.policy, reviewed.policy) &&
      optional(journal.owner, reviewed.owner) &&
      journal.steps.length === expected.length &&
      journal.steps.every(
        (step, i) =>
          step.id === expected[i].id &&
          step.kind === expected[i].kind &&
          step.index === expected[i].index &&
          statuses.includes(step.status)
      )
    )
  }

  // --- Running ---

  /** What `resume` would send of a journal, by the L1 record the node shows now. */
  async rest(journal: DeployJournal): Promise<DeployRest> {
    const record = await this.record(journal)
    const made = journal.steps.filter((s) => s.status === 'published').length
    const all = journal.steps.length
    const lastFailed = journal.steps[all - 1].status === 'failed'
    if (!record && made > 0) return { made, left: all, why: 'unseen' }
    if (record?.isExpired) return { made, left: all, why: 'expired' }
    if (record && lastFailed && lacksChunk(journal, record)) return { made, left: all - made + journal.chunkCount, why: 'chunks' }
    return { made, left: all - made, why: 'rest' }
  }

  /**
   * Sends every step that is not yet published, in order, one wallet prompt
   * at a time. Before the last step it waits until Settlement has received
   * every chunk. Stops at the first failure and leaves that step `failed`.
   */
  async run(journal: DeployJournal, reviewed: ReviewedPlan, options: RunOptions = {}): Promise<DeployPhase> {
    this.requireMatch(journal, reviewed)
    journal.fee = reviewed.plan.fee.toString()
    const update = async () => {
      await this.save(journal)
      options.onUpdate?.(journal)
    }

    for (const step of journal.steps) {
      if (step.status === 'published') continue

      if (step.kind === 'finalize') {
        const ready = await this.waitForChunks(journal)
        if (ready !== 'ready') {
          step.status = 'failed'
          step.error =
            ready === 'expired'
              ? 'The L1 record expired before Settlement received every chunk. Retry starts the deploy over.'
              : 'Settlement did not report every chunk as received in time.'
          await update()
          return 'failed'
        }
      }

      step.status = 'approving'
      step.error = undefined
      await update()
      try {
        const published = await this.deps.wallet.send(this.template(reviewed, step), reviewed.deployer)
        step.hash = hashOf(published)
        step.status = 'published'
        await update()
      } catch (error) {
        step.status = 'failed'
        step.error = error instanceof WalletError || error instanceof Error ? error.message : 'The send failed.'
        await update()
        return 'failed'
      }
    }
    return 'submitted'
  }

  /**
   * Continues a journal after a reload. It reads the chunked-input record from
   * Settlement and the journal's own record of what was published:
   *
   * - A record that is missing (the deploy never started, or expired) or
   *   expired restarts every step.
   * - A live record keeps the published steps and resends the rest. The
   *   start is never resent while its record lives.
   * - A live record short of chunks with every chunk published and a
   *   failed finalize resends every chunk; Settlement refuses the ones
   *   it already holds. With the finalize not failed, the wait for the
   *   last receives runs again.
   * - With no record and a published last step, the deploy is submitted.
   * - With no record, a published start and a last step not published,
   *   the node may not show the start yet: the record is read again,
   *   `recordWaitPolls` times at most, before the deploy starts over.
   */
  async resume(journal: DeployJournal, reviewed: ReviewedPlan, options: RunOptions = {}): Promise<DeployPhase> {
    this.requireMatch(journal, reviewed)
    const last = journal.steps[journal.steps.length - 1]
    const lastFailed = last.status === 'failed'
    // A failure belongs to the last attempt, and the reads below can take a while.
    for (const step of journal.steps) {
      if (step.status !== 'failed') continue
      step.status = 'waiting'
      step.error = undefined
    }
    options.onUpdate?.(journal)

    let record = await this.record(journal)
    if (!record && last.status !== 'published' && journal.steps[0].status === 'published') {
      for (let i = 0; i < this.deps.recordWaitPolls && !record; i++) {
        await this.deps.sleep(this.deps.pollIntervalMs)
        record = await this.record(journal)
      }
    }

    if (!record) {
      if (last.status === 'published') return 'submitted'
      this.restart(journal)
    } else if (record.isExpired) {
      this.restart(journal)
    } else {
      if (BigInt(record.plasmaLimit) > reviewed.plasmaLimit) {
        throw new Error(
          `Settlement holds this deploy's L1 record with plasma limit ${record.plasmaLimit}, above the domain's maxInputGas ${reviewed.plasmaLimit}, so it refuses the finalize. The record expires at height ${record.expiresAtHeight}. Retry after that.`
        )
      }
      const chunks = journal.steps.filter((s) => s.kind === 'chunk')
      for (const step of journal.steps) {
        if (step.status !== 'published') step.status = 'waiting'
      }
      if (lastFailed && lacksChunk(journal, record)) {
        for (const step of chunks) {
          step.status = 'waiting'
          step.hash = undefined
          step.error = undefined
        }
      }
    }
    return this.run(journal, reviewed, options)
  }

  private restart(journal: DeployJournal): void {
    for (const step of journal.steps) {
      step.status = 'waiting'
      step.hash = undefined
      step.error = undefined
    }
  }

  private requireMatch(journal: DeployJournal, reviewed: ReviewedPlan): void {
    if (!this.matches(journal, reviewed)) throw new Error('The journal does not match the reviewed plan.')
  }

  private template(reviewed: ReviewedPlan, step: DeployStep): AccountBlockTemplate {
    const w = this.deps.writer
    const { domainId, plan } = reviewed
    switch (step.kind) {
      case 'start':
        return w.start(domainId, plan, reviewed.plasmaLimit)
      case 'chunk':
        return w.chunk(domainId, plan, step.index ?? 0)
      case 'finalize':
        return w.finalize(domainId, plan)
    }
  }

  private async record(journal: DeployJournal): Promise<SettlementChunkedInputRecord | null> {
    return this.deps.reads.getChunkedInputRecord(
      journal.domainId,
      journal.deployer,
      Hash.parse(journal.payloadHash)
    )
  }

  /**
   * Polls the chunked-input record until Settlement has received every
   * chunk. An expired record ends the wait at once.
   */
  private async waitForChunks(journal: DeployJournal): Promise<'ready' | 'expired' | 'timeout'> {
    for (let i = 0; i < this.deps.maxPolls; i++) {
      const record = await this.record(journal)
      if (record?.isExpired) return 'expired'
      if (record && record.receivedCount >= journal.chunkCount) return 'ready'
      await this.deps.sleep(this.deps.pollIntervalMs)
    }
    return 'timeout'
  }

  /**
   * Why Settlement refused the finalize of `reviewed`, from what the
   * node reads now, in the order Settlement checks.
   */
  async refusalReason(reviewed: ReviewedPlan): Promise<string> {
    const prefix = 'Settlement refused the finalize. '
    const { domainId, plan } = reviewed
    const [domain, pause, frontier, record, periphery] = await Promise.all([
      this.deps.reads.getDomain(domainId),
      this.deps.reads.getPauseState(),
      this.deps.reads.getFrontierHeight(),
      this.deps.reads.getChunkedInputRecord(domainId, reviewed.deployer, plan.payloadHash),
      this.deps.reads.getPeripheryConfig(),
    ])
    if (!domain) return `${prefix}Domain ${domainId} is not registered.`
    const own = pause.domains.find((d) => d.domainId === domainId)
    if (
      (pause.global && inForce(pause.global.submitPaused, pause.global.submitEndHeight, frontier)) ||
      (own && inForce(own.submitPaused, own.submitEndHeight, frontier))
    ) {
      return `${prefix}Batch submission is paused for this domain.`
    }
    if (domain.status === settlement.DomainStatus.PAUSED) return `${prefix}Domain ${domainId} is paused.`
    if (!record || record.isExpired) return `${prefix}The L1 record of this deploy expired.`
    const config = settlement.decodeRuntimeConfig(domain.runtimeConfig)
    if (BigInt(record.plasmaLimit) > config.maxInputGas) {
      return `${prefix}The deploy started with plasma limit ${record.plasmaLimit}, above the domain's maxInputGas ${config.maxInputGas}.`
    }
    if (record.totalSize > config.maxChunkedPayload) {
      return `${prefix}The payload is ${record.totalSize} bytes, above the domain's maxChunkedPayload ${config.maxChunkedPayload}.`
    }
    if (!periphery || plan.totalSize * periphery.znnPerByteOfPayload !== plan.fee) {
      const now = periphery ? plan.totalSize * periphery.znnPerByteOfPayload : 0n
      return `${prefix}The payload price changed: the finalize carried ${plan.fee} base units of ZNN, and Settlement now charges ${now}.`
    }
    return `${prefix}The console found no cause in the domain, its pauses, the L1 record or the price.`
  }
}

/** The block hash in a wallet's published-block JSON. */
function hashOf(published: unknown): string {
  const hash = (published as { hash?: unknown } | null)?.hash
  return typeof hash === 'string' ? hash : ''
}

/** The service wired to the live singletons. */
export function createDeployService(deps: {
  reads: DeployReads
  accounts: DeployAccounts
}): DeployService {
  return new DeployService({
    reads: deps.reads,
    accounts: deps.accounts,
    writer: SettlementWriteService.getInstance(),
    wallet: lazyWallet,
    storage: storageService,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    pollIntervalMs: 5000,
    maxPolls: 36,
    recordWaitPolls: 6,
  })
}
