import { Address, Hash, SETTLEMENT_ADDRESS, settlement } from 'znn-typescript-sdk'
import type { SettlementChunkedInputRecord, SettlementPauseInfo } from 'znn-typescript-sdk'
import { storageService } from './storage/storage-service'
import type { StorageAdapter } from '../types/index'
import { SettlementWriteService } from './settlement-write-service'
import { inForce } from './pause'
import { GatewayService } from './gateway-service'
import { answerOf, verificationState } from './verification'
import { isRefusedStatus } from './tx-tracker-service'
import { ZenonService } from './zenon-service'
import { WalletError } from './wallet-provider'
import type { WalletProviderService } from './wallet-provider-service'
import { lazyWallet } from './wallet-loader'
import type { AccountBlockTemplate } from 'znn-typescript-sdk'
import { NotFoundError, StaleAnswerError } from 'zeno-client'
import type { ContractView } from 'zeno-client'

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
  /** The hash under which the console found the send on L1 after it had taken it for failed. */
  foundAs?: string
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
  /** The starts that came before the one in `steps`, oldest first. A finalize after any of them has paid for this deploy. */
  earlierStarts?: string[]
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

export type PreflightProblemKind =
  | 'peripheryUnset'
  | 'domainPaused'
  | 'insufficientZnn'
  | 'unknownDomain'
  | 'contractUnchecked'
  | 'noContract'
  | 'immutable'
  | 'notOwner'
  | 'sameModule'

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

export interface DeployContracts {
  /** The contract at the latest tag, and whether the console could check it. */
  getContract(domainId: number, contractId: string): Promise<{ view: ContractView | null; checked: boolean }>
}

export interface SendSearch {
  /** The hash of the send. Null when the node shows none, or only ones that Settlement refused. */
  hash: string | null
  /**
   * What the node shows of the last start. The sends of an account are in order, so a node that has
   * it also has every send before it. Once it is `received`, a missing L1 record says something too.
   */
  start: 'missing' | 'sent' | 'received'
}

export interface DeploySends {
  /** Looks for a send with `data` that `address` made to Settlement after `first`, the first start of a deploy. `last` is its last one. */
  find(address: string, data: Uint8Array, first: string, last: string): Promise<SendSearch>
}

export interface DeployDeps {
  reads: DeployReads
  accounts: DeployAccounts
  contracts: DeployContracts
  sends: DeploySends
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

export interface RunOptions {
  /** Called with the journal after every step change. */
  onUpdate?: (journal: DeployJournal) => void
}

export const journalId = (domainId: number, deployer: string, payloadHash: string) =>
  `${domainId}:${deployer}:${payloadHash}`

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

  /** What blocks a deploy or an upgrade before any send. An empty list means go. */
  async preflight(input: {
    domainId: number
    deployer: string
    fee: bigint
    /** The contract an upgrade replaces, and the SHA3-256 of its new module. */
    upgrade?: { contractId: string; codeHash: string }
  }): Promise<PreflightProblem[]> {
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
    if (domain && input.upgrade) {
      problems.push(...(await this.upgradeProblems(input.domainId, input.deployer, input.upgrade)))
    }
    return problems
  }

  /** Why the runtime would reject an upgrade. The fee is paid on L1 before it does, and is not returned. */
  private async upgradeProblems(
    domainId: number,
    deployer: string,
    upgrade: { contractId: string; codeHash: string }
  ): Promise<PreflightProblem[]> {
    const { view, checked } = await this.deps.contracts.getContract(domainId, upgrade.contractId)
    if (!checked) {
      return [
        {
          kind: 'contractUnchecked',
          message:
            "The console has not checked this contract against Settlement yet, so it cannot tell whether the upgrade would be accepted. Try again once the contract's batch is checked.",
        },
      ]
    }
    const lost = 'The upgrade would be rejected and its fee kept.'
    if (!view?.codeHash) return [{ kind: 'noContract', message: `Domain ${domainId} has no such contract. ${lost}` }]
    if (view.upgradePolicy !== 'OWNER_UPGRADEABLE') {
      return [{ kind: 'immutable', message: `The contract is immutable. ${lost}` }]
    }
    const problems: PreflightProblem[] = []
    if (view.owner !== deployer) {
      problems.push({ kind: 'notOwner', message: `The contract's owner is ${view.owner}, not the connected address. ${lost}` })
    }
    if (view.sourceCodeHash?.toLowerCase() === upgrade.codeHash.toLowerCase()) {
      problems.push({ kind: 'sameModule', message: `The contract already runs this module. ${lost}` })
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
        const template = this.template(reviewed, step)
        if (step.kind === 'finalize') {
          // Only this send pays the fee. A node that has the last start also has any finalize before it. It can take a
          // momentum to have it, when the L1 record is still the one of an equal deploy that has just gone out.
          let paid = await this.findFinalize(journal, template)
          for (let i = 0; i < this.deps.recordWaitPolls && paid.start === 'missing'; i++) {
            await this.deps.sleep(this.deps.pollIntervalMs)
            paid = await this.findFinalize(journal, template)
          }
          if (paid.hash) return await this.finish(journal, paid.hash, options)
          if (paid.start === 'missing') throw new Error(NODE_BEHIND)
        }
        const published = await this.deps.wallet.send(template, reviewed.deployer)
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
   *
   * A finalize takes the record away. One that the journal does not hold
   * as published is looked for first, and again before the deploy starts
   * over. A node that is behind the last start cannot tell, so there the
   * deploy does not start over. An upgrade that the runtime would reject
   * by now is not continued.
   */
  async resume(journal: DeployJournal, reviewed: ReviewedPlan, options: RunOptions = {}): Promise<DeployPhase> {
    this.requireMatch(journal, reviewed)
    const last = journal.steps[journal.steps.length - 1]
    let record = await this.record(journal)
    const template = this.template(reviewed, last)
    let finalize = await this.findFinalize(journal, template)
    if (finalize.hash) return this.finish(journal, finalize.hash, options)
    if (journal.contractId) {
      // The review can be old by now.
      const upgrade = { contractId: journal.contractId, codeHash: journal.codeHash }
      const [problem] = await this.upgradeProblems(journal.domainId, journal.deployer, upgrade)
      if (problem) throw new Error(problem.message)
    }
    if (!record && last.status !== 'published' && journal.steps[0].status === 'published') {
      for (let i = 0; i < this.deps.recordWaitPolls && !record; i++) {
        await this.deps.sleep(this.deps.pollIntervalMs)
        finalize = await this.findFinalize(journal, template)
        if (finalize.hash) return this.finish(journal, finalize.hash, options)
        record = await this.record(journal)
      }
    }
    if ((!record || record.isExpired) && last.status !== 'published') {
      finalize = await this.findFinalize(journal, template)
      if (finalize.hash) return this.finish(journal, finalize.hash, options)
      if (finalize.start !== 'received') throw new Error(NODE_BEHIND)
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
      const resendChunks =
        last.status === 'failed' &&
        record.receivedCount < journal.chunkCount &&
        chunks.every((s) => s.status === 'published')
      for (const step of journal.steps) {
        if (step.status !== 'published') step.status = 'waiting'
      }
      if (resendChunks) {
        for (const step of chunks) {
          step.status = 'waiting'
          step.hash = undefined
          step.error = undefined
        }
      }
    }
    return this.run(journal, reviewed, options)
  }

  /**
   * Looks for a finalize of this deploy that failed for the console only:
   * the node showed it late, the wallet answered late, or the page was
   * closed before it did.
   */
  private async findFinalize(journal: DeployJournal, finalize: AccountBlockTemplate): Promise<SendSearch> {
    const last = journal.steps[journal.steps.length - 1]
    const starts = [...(journal.earlierStarts ?? []), journal.steps[0].hash].filter((hash) => !!hash) as string[]
    if (last.status === 'published' || starts.length === 0) return { hash: null, start: 'received' }
    return this.deps.sends.find(journal.deployer, finalize.data, starts[0], starts[starts.length - 1])
  }

  /** Ends the journal with a finalize that was on L1 already. */
  private async finish(journal: DeployJournal, hash: string, options: RunOptions): Promise<DeployPhase> {
    markFinalized(journal, hash)
    await this.save(journal)
    options.onUpdate?.(journal)
    return 'submitted'
  }

  /**
   * The journal as finished when its finalize is on L1 although the journal
   * does not say so, else null. It is not stored: whoever shows it does that.
   */
  async finishedLate(journal: DeployJournal, reviewed: ReviewedPlan): Promise<DeployJournal | null> {
    const { hash } = await this.findFinalize(journal, this.template(reviewed, journal.steps[journal.steps.length - 1]))
    return hash ? markFinalized(structuredClone(journal), hash) : null
  }

  private restart(journal: DeployJournal): void {
    const start = journal.steps[0].hash
    if (start) journal.earlierStarts = [...(journal.earlierStarts ?? []), start]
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

const NODE_BEHIND =
  'The node does not show that Settlement received the last start of this deploy, so the console cannot tell whether the deploy is paid for already. It has sent nothing more. Try again in a minute, or with another node. If you discard the deploy instead, a new one can cost the fee a second time.'

function markFinalized(journal: DeployJournal, hash: string): DeployJournal {
  const last = journal.steps[journal.steps.length - 1]
  Object.assign(last, { status: 'published', hash, foundAs: hash, error: undefined })
  return journal
}

const liveContracts: DeployContracts = {
  async getContract(domainId, contractId) {
    const contracts = await (await GatewayService.getInstance().client()).contracts(domainId)
    try {
      const answer = answerOf(await contracts.contract(contractId, 'latest'))
      return { view: answer.result, checked: verificationState({ check: answer.check ?? null }) === 'verified' }
    } catch (err) {
      // For a moment after a batch is accepted, the gateway or the node does not have it yet.
      if (err instanceof NotFoundError || err instanceof StaleAnswerError) return { view: null, checked: false }
      throw err
    }
  },
}

/** The blocks of an account that are read at a time. */
const SENDS_PAGE_SIZE = 50

const liveSends: DeploySends = {
  async find(address, data, first, last) {
    const zenonService = ZenonService.getInstance()
    await zenonService.ensureInitialized()
    const { ledger } = zenonService.getZenon()
    const from = await ledger.getAccountBlockByHash(Hash.parse(first))
    const upTo = last === first ? from : await ledger.getAccountBlockByHash(Hash.parse(last))
    if (!from || !upTo) return { hash: null, start: 'missing' }
    const start = upTo.pairedAccountBlock ? 'received' : 'sent'
    for (let height = from.height + 1; ; height += SENDS_PAGE_SIZE) {
      const { list } = await ledger.getAccountBlocksByHeight(Address.parse(address), height, SENDS_PAGE_SIZE)
      const found = list.find((block) => {
        const received = block.pairedAccountBlock
        return (
          block.toAddress.toString() === SETTLEMENT_ADDRESS.toString() &&
          Buffer.from(data).equals(block.data) &&
          !(received && isRefusedStatus(received.data))
        )
      })
      if (found) return { hash: found.hash.toString(), start }
      if (list.length < SENDS_PAGE_SIZE) return { hash: null, start }
    }
  },
}

/** The service wired to the live singletons. */
export function createDeployService(deps: {
  reads: DeployReads
  accounts: DeployAccounts
}): DeployService {
  return new DeployService({
    reads: deps.reads,
    accounts: deps.accounts,
    contracts: liveContracts,
    sends: liveSends,
    writer: SettlementWriteService.getInstance(),
    wallet: lazyWallet,
    storage: storageService,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    pollIntervalMs: 5000,
    maxPolls: 36,
    recordWaitPolls: 6,
  })
}
