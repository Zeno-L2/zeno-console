import { computed, ref, shallowRef } from 'vue'
import { Address, Hash, settlement } from 'znn-typescript-sdk'
import {
  WASM_DEPLOYER,
  encodeUpgradeCall,
  parseInterface,
  prepareDeploy,
  sha3,
} from 'zeno-client'
import type { ContractInterface } from 'zeno-client'
import type { SettlementChunkedInputRecord } from 'znn-typescript-sdk'
import { AccountService } from '../account-service'
import { SettlementService } from '../settlement-service'
import type { StepItem } from 'nom-ui-vue'
import { DeployService, createDeployService, journalId } from '../deploy-service'
import type {
  DeployJournal,
  DeployPhase,
  PreflightProblem,
  ReviewedPlan,
  UpgradePolicyName,
} from '../deploy-service'
import { SettlementWriteService } from '../settlement-write-service'
import { moduleProblem } from '../module-check'
import { useWalletProvider } from './useWalletProvider'

/** The hard ceiling on a domain's max_chunked_payload. The domain's own value is checked when the plan is built. */
export const MAX_MODULE_BYTES = 256 * 1024

export type DeployStepNumber = 1 | 2 | 3 | 4 | 5
export type { UpgradePolicyName }

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')

// Module-level reactive state, shared across every useDeploy() caller
const step = ref<DeployStepNumber>(1)
const mode = ref<'deploy' | 'upgrade'>('deploy')
const upgradeContractId = ref<string | null>(null)
const moduleFile = ref<File | null>(null)
const moduleBytes = shallowRef<Uint8Array | null>(null)
const interfaceFile = ref<File | null>(null)
const iface = shallowRef<ContractInterface | null>(null)
/** The encodings the domain accepts, when known. Null skips the check. */
const acceptedEncodings = ref<string[] | null>(null)
const loadError = ref<string | null>(null)
const interfaceError = ref<string | null>(null)
const policy = ref<UpgradePolicyName>('IMMUTABLE')
const owner = ref('')
/** What the user reviewed. `send()` builds every block from it. */
const reviewed = shallowRef<ReviewedPlan | null>(null)
const plan = computed(() => reviewed.value?.plan ?? null)
/** The domain the plan was checked against. */
const plannedDomainId = computed(() => reviewed.value?.domainId ?? null)
const records = shallowRef<SettlementChunkedInputRecord[]>([])
const availablePlasma = ref(0)
const problems = ref<PreflightProblem[]>([])
const journal = ref<DeployJournal | null>(null)
const pending = ref<DeployJournal[]>([])
const phase = ref<DeployPhase>('idle')
/** True while a retry reads what it needs, before its first send. */
const isRetrying = ref(false)
const error = ref<string | null>(null)
const isBuilding = ref(false)

let service: DeployService | null = null
// Only the latest loadRecords() call may write `records`.
let recordsRequest = 0
// clearPlan() moves it, so a build that started before cannot write its plan.
let planRequest = 0
/** What the review found stored for its deploy, as `stampOf` gives it. */
let seen = ''

/** Replaces the live service. Tests use it. */
export function setDeployService(next: DeployService | null) {
  service = next
}

function deployService(): DeployService {
  if (!service) {
    service = createDeployService({
      reads: SettlementService.getInstance(),
      accounts: { getBalance: (address) => AccountService.getInstance().getBalance(address) },
    })
  }
  return service
}

export function useDeploy() {
  const wallet = useWalletProvider()

  const moduleHash = computed(() => (moduleBytes.value ? hex(sha3(moduleBytes.value)) : null))

  async function loadModule(file: File | null) {
    loadError.value = null
    moduleFile.value = file
    moduleBytes.value = null
    clearPlan()
    if (!file) return
    if (file.size > MAX_MODULE_BYTES) {
      loadError.value = `The module is ${file.size} bytes, above the ${MAX_MODULE_BYTES} byte limit.`
      return
    }
    const bytes = new Uint8Array(await file.arrayBuffer())
    loadError.value = moduleProblem(bytes)
    if (loadError.value) return
    moduleBytes.value = bytes
    if (iface.value) checkInterface()
  }

  function checkInterface() {
    interfaceError.value = null
    const f = iface.value
    if (!f) return
    if (moduleHash.value && f.code_hash.toLowerCase() !== moduleHash.value) {
      interfaceError.value = 'The interface file belongs to a different module: its code_hash does not match.'
    } else if (acceptedEncodings.value && !acceptedEncodings.value.includes(f.encoding)) {
      interfaceError.value = `The domain does not accept the ${f.encoding} encoding.`
    }
  }

  async function loadInterface(file: File | null) {
    interfaceError.value = null
    interfaceFile.value = file
    iface.value = null
    if (!file) return
    try {
      iface.value = parseInterface(JSON.parse(await file.text()))
      checkInterface()
    } catch (err) {
      interfaceError.value = err instanceof Error ? err.message : 'The interface file could not be read.'
    }
  }

  /** A journal is finished when its last step is published. */
  const isFinished = (j: DeployJournal) => j.steps[j.steps.length - 1].status === 'published'

  /** Lists the journals that did not finish, so the page can offer to resume them. */
  async function loadPending() {
    const all = await deployService().journals()
    pending.value = all.filter((j) => !isFinished(j))
  }

  /** Reads the connected address's unfinished chunked-input records on L1 in `domainId`. */
  async function loadRecords(domainId: number) {
    const request = ++recordsRequest
    const address = wallet.address.value
    if (!address) {
      records.value = []
      return
    }
    try {
      const list = (await SettlementService.getInstance().getChunkedInputRecords(domainId, address)).list
      const deployer = WASM_DEPLOYER.toString()
      if (request === recordsRequest) {
        records.value = list.filter((r) => r.targetContract.toString() === deployer)
      }
    } catch {
      if (request === recordsRequest) records.value = []
    }
  }

  /** The stored journal of the plan as finished, when its finalize is on L1 although the journal does not say so. */
  async function finishedAfterAll(r: ReviewedPlan): Promise<DeployJournal | null> {
    const svc = deployService()
    const stored = await svc.journal(journalId(r.domainId, r.deployer, r.plan.payloadHash.toString()))
    return stored && svc.matches(stored, r) ? svc.finishedLate(stored, r) : null
  }

  /** Drops the plan and the domain it was checked against. */
  function clearPlan() {
    planRequest++
    isBuilding.value = false
    reviewed.value = null
  }

  /**
   * Sets the upgrade target, or none for a deploy. A new target or mode
   * resets the flow to step 1, unless a send is running.
   */
  function configureUpgrade(contractId: string | null) {
    if (phase.value === 'sending') return
    const target = contractId ? contractId.toLowerCase() : null
    const nextMode = target ? 'upgrade' : 'deploy'
    if (nextMode !== mode.value || target !== upgradeContractId.value) reset()
    mode.value = nextMode
    upgradeContractId.value = target
  }

  /**
   * Builds the plan from the module, the configuration and the live
   * prices, then runs the preflight checks against `domainId`. Moves to
   * the review step.
   */
  async function buildPlan(domainId: number) {
    error.value = null
    // A rebuild that cannot start leaves no earlier review standing.
    clearPlan()
    const address = wallet.address.value
    const bytes = moduleBytes.value
    if (!address) {
      error.value = 'Connect a wallet first.'
      return
    }
    if (!bytes) {
      error.value = 'Load a module first.'
      return
    }
    const request = planRequest
    isBuilding.value = true
    // Everything the plan encodes is read here, before the first await.
    const input = {
      mode: mode.value,
      policy: policy.value,
      owner: owner.value,
      target: upgradeContractId.value,
      iface: iface.value,
      encodings: acceptedEncodings.value,
      codeHash: moduleHash.value as string,
    }
    try {
      const settlementReads = SettlementService.getInstance()
      const domain = await settlementReads.getDomain(domainId)
      if (request !== planRequest) return
      if (!domain) throw new Error(`Domain ${domainId} is not registered.`)
      const config = settlement.decodeRuntimeConfig(domain.runtimeConfig)
      const periphery = await settlementReads.getPeripheryConfig()
      if (request !== planRequest) return
      const info = await AccountService.getInstance().getPlasma(address)
      if (request !== planRequest) return
      availablePlasma.value = info.currentPlasma

      let payload: Uint8Array
      let ownerAddress: Address | null = null
      if (input.mode === 'deploy') {
        ownerAddress =
          input.policy === 'OWNER_UPGRADEABLE'
            ? Address.parse(input.owner || address)
            : Address.fromCore(Buffer.alloc(20))
        payload = prepareDeploy(
          bytes,
          { upgradePolicy: settlement.UpgradePolicy[input.policy], owner: ownerAddress },
          input.iface ?? undefined,
          {
            interfaceEncodings: input.encodings ?? undefined,
            maxChunkedPayload: config.maxChunkedPayload,
          }
        )
      } else {
        payload = encodeUpgradeCall(Hash.parse(input.target as string), bytes)
        if (payload.length > config.maxChunkedPayload) {
          throw new Error(
            `The upgrade payload is ${payload.length} bytes, above the domain's max_chunked_payload ${config.maxChunkedPayload}.`
          )
        }
      }

      const built = SettlementWriteService.getInstance().planChunkedInput(
        payload,
        periphery?.znnPerByteOfPayload ?? 0n,
        info.currentPlasma
      )
      const found = await deployService().preflight({
        domainId,
        deployer: address,
        fee: built.fee,
        upgrade: input.mode === 'upgrade' ? { contractId: input.target as string, codeHash: input.codeHash } : undefined,
      })
      if (request !== planRequest) return
      seen = stampOf(await deployService().journal(journalId(domainId, address, built.payloadHash.toString())))
      if (request !== planRequest) return
      reviewed.value = {
        mode: input.mode,
        domainId,
        deployer: address,
        upgradeContractId: input.mode === 'upgrade' ? input.target : null,
        codeHash: input.codeHash,
        policy: input.mode === 'deploy' ? input.policy : null,
        owner: ownerAddress ? ownerAddress.toString() : null,
        plasmaLimit: config.maxInputGas,
        plan: built,
      }
      const finished = await finishedAfterAll(reviewed.value)
      if (request !== planRequest) return
      if (finished) {
        showFinished(finished)
        // Not before it shows: a review that another one has replaced must leave it for that one to find.
        await deployService().save(finished)
        return
      }
      problems.value = found
      step.value = 3
    } catch (err) {
      if (request !== planRequest) return
      // A review that is not complete offers no send.
      reviewed.value = null
      error.value = err instanceof Error ? err.message : 'The deploy could not be planned.'
    } finally {
      if (request === planRequest) isBuilding.value = false
    }
  }

  /** Starts the sends to the reviewed domain. Needs a plan. */
  async function send() {
    const address = wallet.address.value
    const r = reviewed.value
    if (!r || !address) return
    if (address !== r.deployer) {
      clearPlan()
      step.value = r.mode === 'upgrade' ? 1 : 2
      error.value = 'The wallet account changed after you reviewed the deploy. Review it again before sending.'
      return
    }
    error.value = null
    step.value = 4
    phase.value = 'sending'
    try {
      const svc = deployService()
      const stored = await svc.journal(journalId(r.domainId, r.deployer, r.plan.payloadHash.toString()))
      // Another tab can have sent the same deploy since the review. One more would cost one more fee.
      const isMine = stored !== null && journal.value !== null && stored.createdAt === journal.value.createdAt
      if (isMine && isFinished(stored)) return showFinished(stored)
      const isSame = stored === null || svc.matches(stored, r)
      if (!isMine && isSame && stampOf(stored) !== seen) {
        phase.value = 'failed'
        return await reviewAgain(r, 'This deploy was sent, finished or dropped in another tab since your review. Check the new plan, then send.')
      }
      const existing = stored && !isFinished(stored) && isSame ? stored : null
      journal.value = existing ?? (await svc.begin(r))
      phase.value = await svc.resume(journal.value, r, { onUpdate: (j) => (journal.value = { ...j }) })
      if (phase.value === 'submitted') step.value = 5
    } catch (err) {
      phase.value = 'failed'
      error.value = err instanceof Error ? err.message : 'The deploy failed.'
    }
  }

  /** Changes when a deploy is begun, finished or dropped. */
  const stampOf = (j: DeployJournal | null) => (j ? `${j.createdAt} ${isFinished(j)}` : '')

  /** Goes to the result of a deploy whose sends are all made. */
  function showFinished(finished: DeployJournal) {
    journal.value = finished
    phase.value = 'submitted'
    step.value = 5
  }

  /** Goes back to the review with a new plan, and says why. When none can be built, the old one stays for another retry. */
  async function reviewAgain(r: ReviewedPlan, why: string) {
    await buildPlan(r.domainId)
    if (reviewed.value && step.value === 3) {
      phase.value = 'idle'
      error.value = why
    } else if (!reviewed.value && step.value === 4) {
      reviewed.value = r
    }
  }

  /**
   * Retries from the first step that is not published. When the
   * domain's limits or the payload price changed since the review, it
   * returns to the review step with a new plan instead. It goes on with
   * the same deploy and begins no other, which would cost its fee again:
   * one that another tab has finished shows its result.
   */
  async function retry() {
    const r = reviewed.value
    if (isRetrying.value || phase.value === 'sending') return
    if (!r) {
      await send()
      return
    }
    isRetrying.value = true
    try {
      const mine = journal.value
      const svc = deployService()
      const stored = mine && (await svc.journal(mine.id))
      if (mine && stored && stored.createdAt !== mine.createdAt) {
        return await reviewAgain(r, 'This deploy was begun again in another tab. Check the new plan, then send.')
      }
      if (stored && isFinished(stored)) return showFinished(stored)
      // Dropped in another tab. Its sends are made all the same.
      if (mine && !stored && mine.steps.some((s) => s.hash)) await svc.save(mine)

      const reads = SettlementService.getInstance()
      const [domain, periphery] = await Promise.all([reads.getDomain(r.domainId), reads.getPeripheryConfig()])
      // The user has discarded the deploy meanwhile.
      if (reviewed.value !== r) return
      const config = domain ? settlement.decodeRuntimeConfig(domain.runtimeConfig) : null
      const fee = r.plan.totalSize * (periphery?.znnPerByteOfPayload ?? 0n)
      const changed =
        !config ||
        config.maxInputGas !== r.plasmaLimit ||
        BigInt(config.maxChunkedPayload) < r.plan.totalSize ||
        fee !== r.plan.fee
      if (changed) {
        return await reviewAgain(r, "The payload price or the domain's limits changed since your review. Check the new plan, then send.")
      }
    } catch (err) {
      phase.value = 'failed'
      error.value = err instanceof Error ? err.message : 'The deploy could not be checked.'
      return
    } finally {
      isRetrying.value = false
    }
    await send()
  }

  /** Ends the finalize step with Settlement's refusal. */
  async function finalizeRefused() {
    const j = journal.value
    const r = reviewed.value
    if (!j || !r) return
    let reason: string
    try {
      reason = await deployService().refusalReason(r)
    } catch (err) {
      reason = `Settlement refused the finalize. The console could not read the cause: ${err instanceof Error ? err.message : 'the read failed.'}`
    }
    const steps = j.steps.map((s, i) => (i === j.steps.length - 1 ? { ...s, status: 'failed' as const, error: reason } : s))
    const next = { ...j, steps }
    await deployService().save(next)
    journal.value = next
    phase.value = 'failed'
    step.value = 4
    error.value = reason
  }

  async function discard() {
    if (journal.value) await deployService().remove(journal.value.id)
    reset()
    await loadPending()
  }

  /** Drops one unfinished journal from this browser and refreshes the list. */
  async function discardPending(id: string) {
    await deployService().remove(id)
    await loadPending()
  }

  function reset() {
    step.value = 1
    moduleFile.value = null
    moduleBytes.value = null
    interfaceFile.value = null
    iface.value = null
    loadError.value = null
    interfaceError.value = null
    clearPlan()
    problems.value = []
    journal.value = null
    phase.value = 'idle'
    error.value = null
  }

  const stepItems = computed<StepItem[]>(() =>
    (journal.value?.steps ?? []).map((s) => ({
      id: s.id,
      title:
        s.kind === 'start'
          ? 'Start deploy'
          : s.kind === 'chunk'
            ? `Chunk ${(s.index ?? 0) + 1} of ${journal.value?.chunkCount}`
            : 'Finalize',
      description: s.error ?? (s.hash ? `Published as ${s.hash.slice(0, 10)}...` : s.status === 'approving' ? 'Waiting for wallet approval' : undefined),
      state: s.status === 'waiting' ? 'waiting' : s.status === 'approving' ? 'active' : s.status === 'published' ? 'done' : 'failed',
    }))
  )

  const blocked = computed(() => isBuilding.value || problems.value.length > 0)

  return {
    step,
    mode,
    upgradeContractId,
    moduleFile,
    moduleBytes,
    moduleHash,
    interfaceFile,
    iface,
    acceptedEncodings,
    loadError,
    interfaceError,
    policy,
    owner,
    reviewed,
    plan,
    plannedDomainId,
    records,
    availablePlasma,
    problems,
    blocked,
    journal,
    pending,
    phase,
    isRetrying,
    error,
    isBuilding,
    stepItems,
    loadModule,
    loadInterface,
    loadPending,
    loadRecords,
    clearPlan,
    configureUpgrade,
    buildPlan,
    send,
    retry,
    finalizeRefused,
    discard,
    discardPending,
    reset,
  }
}
