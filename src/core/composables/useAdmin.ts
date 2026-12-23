import { computed, ref, shallowRef, watch } from 'vue'
import { SettlementService } from '../settlement-service'
import type { SettlementDomainInfo } from 'znn-typescript-sdk'
import { useNetwork } from './useNetwork'
import { useSettlement } from './useSettlement'
import { effectOf, evaluateProposal, executeProblem, registerProblem } from '../admin-actions'
import type { AdminAction, ProposalState, SendEffect, TimedMethod } from '../admin-actions'
import { storedTexts } from '../admin-stored'
import type { NetworkRules } from '../../config'
import { isAdminAddress } from '../admin-gate'
import { AdminSendError, AdminService, createAdminService } from '../admin-service'
import type { PauseRequest, SavedProposal } from '../admin-service'
import { useWalletProvider } from './useWalletProvider'

const isSending = ref(false)
const error = ref<string | null>(null)
const lastHash = ref<string | null>(null)
/** True when the last failed send is one the console knows Settlement refused. */
const lastRefused = ref(false)
/** What the last send was: a pause, or a change by its method. Its outcome belongs there. */
const lastSender = ref<TimedMethod | 'pause' | null>(null)

/** Domain records for the checks of a RegisterDomain, replaced on each write. */
const records = shallowRef<Map<number, SettlementDomainInfo | null>>(new Map())
/** The node they are from. */
let recordsFrom = ''
const loading = new Map<string, Promise<void>>()

let service: AdminService | null = null

/** Replaces the live service. Tests use it. */
export function setAdminService(next: AdminService | null) {
  service = next
}

function adminService(): AdminService {
  if (!service) service = createAdminService()
  return service
}

export interface Evaluation {
  /** Why the typed values do not parse, or null. */
  problem: string | null
  key: string | null
  hash: string | null
  state: ProposalState | null
  /** What a send of the values does; null until what Settlement stores of the domain is read. */
  effect: SendEffect | null
  /** Why a send would fail or do more than the form says, or null. */
  blocked: string | null
}

/** The administrator's area: the gate, the proposals and the sends. */
export function useAdmin() {
  const wallet = useWalletProvider()
  const network = useNetwork()
  const settlement = useSettlement()

  const administrator = computed(() => network.rules.value?.administrator ?? null)
  const isAdmin = computed(() => isAdminAddress(wallet.address.value, administrator.value))

  // Another network can have another domain under the same id.
  watch(
    network.currentNode,
    (node) => {
      if (node === recordsFrom) return
      recordsFrom = node
      records.value = new Map()
    },
    { immediate: true }
  )

  /** Reads the domain's record into the cache; an error adds none. */
  function loadRecord(domainId: number): Promise<void> {
    const node = network.currentNode.value
    const key = `${node} ${domainId}`
    const running = loading.get(key)
    if (running) return running
    const read = (async () => {
      try {
        const record = await SettlementService.getInstance().getDomain(domainId)
        if (network.currentNode.value !== node) return
        records.value = new Map(records.value).set(domainId, record)
      } catch {
        // No entry: the evaluation says the record was not read.
        if (records.value.has(domainId)) {
          const next = new Map(records.value)
          next.delete(domainId)
          records.value = next
        }
      } finally {
        loading.delete(key)
      }
    })()
    loading.set(key, read)
    return read
  }

  /** Reads what a RegisterDomain send depends on. For a new domain that is also whether the one before it exists. */
  async function loadDomain(domainId: number): Promise<void> {
    await loadRecord(domainId)
    if (records.value.get(domainId) === null && domainId > 1) await loadRecord(domainId - 1)
  }

  /**
   * The values Settlement stores now of a change that sends several at
   * once, as the form's texts. Throws why there are none. `domainId` is
   * null for a change of the network.
   */
  async function stored(action: AdminAction, domainId: number | null): Promise<Record<string, string>> {
    if (domainId === null) {
      const prices = await SettlementService.getInstance().getPeripheryConfig().catch(() => undefined)
      if (prices === undefined) throw new Error('The console could not read the values from the node. Try again.')
      if (prices === null) throw new Error('Settlement has no such values yet.')
      return storedTexts(action, prices)
    }
    await loadRecord(domainId)
    const record = records.value.get(domainId)
    if (record === undefined) throw new Error(`The console could not read domain ${domainId} from the node. Try again.`)
    if (record === null) throw new Error(`Domain ${domainId} is not registered, so Settlement stores no values for it.`)
    return storedTexts(action, record)
  }

  /** Parses the typed values and matches them to the challenge pending under their key. */
  function evaluate(action: AdminAction, texts: Record<string, string>): Evaluation {
    try {
      const { params, hashed } = adminService().parse(action, texts, network.rules.value)
      // The height is 0 until the chain's state has been read. Before that nobody knows what is pending.
      const state = settlement.frontierHeight.value === 0 ? null : evaluateProposal(hashed, settlement.challenges.value, settlement.frontierHeight.value)
      const domainId = (params as { domainId?: number }).domainId
      const record = domainId === undefined ? undefined : records.value.get(domainId)
      const previous = domainId === undefined || domainId === 1 ? null : records.value.get(domainId - 1)
      const unread = action.method === 'RegisterDomain' && (record === undefined || (record === null && previous === undefined))
      const effect = unread ? null : effectOf(action.method, params, record ?? null)
      let blocked: string | null = null
      if (state?.kind === 'ready') {
        blocked = executeProblem(action.method, params, record ?? null, settlement.challenges.value, settlement.frontierHeight.value)
      } else if (effect === null) {
        blocked =
          record === null
            ? `The console has not read whether domain ${(domainId as number) - 1} is registered, so it cannot tell whether Settlement takes a new one.`
            : `The console has not read domain ${domainId}'s record, so it cannot tell what this send does.`
      } else if (action.method === 'RegisterDomain') {
        blocked = registerProblem(params, record ?? null, !!previous, settlement.challenges.value, settlement.frontierHeight.value)
      }
      return { problem: null, key: hashed.key, hash: hashed.hash, state, effect, blocked }
    } catch (err) {
      return {
        problem: err instanceof Error ? err.message : 'The values are not valid.',
        key: null,
        hash: null,
        state: null,
        effect: null,
        blocked: null,
      }
    }
  }

  async function run(
    sender: TimedMethod | 'pause',
    send: (rules: NetworkRules) => Promise<string>,
    precheck?: () => Promise<string | null>
  ) {
    lastSender.value = sender
    error.value = null
    lastHash.value = null
    lastRefused.value = false
    const rules = network.rules.value
    if (rules === null) {
      error.value = `The console does not know Settlement's administrator on chain ${network.nodeChainId.value ?? 'unknown'}, so it sends no administrator change.`
      return
    }
    if (!isAdmin.value) {
      error.value = 'Only the network administrator can send this.'
      return
    }
    isSending.value = true
    try {
      const refusal = precheck ? await precheck() : null
      if (refusal !== null) {
        error.value = refusal
        return
      }
      lastHash.value = await send(rules)
    } catch (err) {
      if (err instanceof AdminSendError && err.sendHash) lastHash.value = err.sendHash
      lastRefused.value = err instanceof AdminSendError && err.refused
      error.value = err instanceof Error ? err.message : 'The send failed.'
    } finally {
      isSending.value = false
    }
    // The change shows once its momentum confirms, so the board is read again without blocking the form.
    void settlement.loadOverview()
    // The form's watch reads the domain record again.
    records.value = new Map()
  }

  /**
   * Rereads what the readiness decision uses (the pending changes, the
   * frontier and a RegisterDomain's record) and returns why the send
   * must not go ahead. A failed read blocks the send.
   */
  async function recheck(action: AdminAction, texts: Record<string, string>): Promise<string | null> {
    let domainId: number | undefined
    try {
      const { params } = adminService().parse(action, texts, network.rules.value)
      domainId = (params as { domainId?: number }).domainId
    } catch {
      return null
    }
    const { state: before, effect: shown } = evaluate(action, texts)
    const reads: Promise<unknown>[] = [settlement.loadOverview()]
    if (action.method === 'RegisterDomain' && domainId !== undefined) reads.push(loadDomain(domainId))
    await Promise.all(reads)
    if (settlement.error.value !== null) {
      return "The console could not read Settlement's pending changes, so it sends nothing. Try again."
    }
    const after = evaluate(action, texts)
    if (before?.kind === 'ready' && (after.state?.kind === 'different' || after.state?.kind === 'none')) {
      const now = after.state.kind === 'none' ? 'no change is pending under this key' : 'another proposal now holds this key'
      return `The proposal you were about to execute changed while the console checked it: ${now}. The console sends nothing. Review the values and try again.`
    }
    if (shown && after.effect && JSON.stringify(shown) !== JSON.stringify(after.effect)) {
      return `Domain ${domainId}'s record changed while the console checked it, so this send no longer does what the form said. The console sends nothing. Review the form and try again.`
    }
    return after.blocked
  }

  const send = (action: AdminAction, texts: Record<string, string>) =>
    run(
      action.method,
      (rules) => adminService().send(action, texts, rules),
      () => recheck(action, texts)
    )
  const pause = (request: PauseRequest) => run('pause', (rules) => adminService().pause(request, rules))
  const saved = (key: string): Promise<SavedProposal | null> => adminService().saved(key)

  return { administrator, records, loadRecord, loadDomain, isAdmin, isSending, error, lastHash, lastRefused, lastSender, executors: settlement.executors, challenges: settlement.challenges, frontierHeight: settlement.frontierHeight, evaluate, send, pause, saved, stored, loadOverview: settlement.loadOverview }
}
