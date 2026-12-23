import { ref, shallowRef, watch } from 'vue'
import { GatewayService } from '../gateway-service'
import { SettlementService } from '../settlement-service'
import type { Withdrawal } from '../withdrawal-read-service'
import { useNetwork } from './useNetwork'
import { useWalletProvider } from './useWalletProvider'
import { createWithdrawalService } from '../withdrawal-service'
import { RelayPausedError } from '../withdrawal-service'
import type { WithdrawalService } from '../withdrawal-service'

// Module-level reactive state, shared across every useWithdrawals() caller
const withdrawals = shallowRef<Withdrawal[]>([])
const more = ref(false)
const relayPaused = ref(false)
/** Settlement holds a withdrawal of the loaded domain for release, whoever it is for. */
const hasQueued = ref(false)
const isLoading = ref(false)
const busyId = ref<string | null>(null)
const isReleasing = ref(false)
/** Why the last relay or release was not sent. */
const error = ref<string | null>(null)
/** Why the loaded domain's list could not be read. The list says nothing while this is set. */
const loadError = ref<string | null>(null)
const lastHash = ref<string | null>(null)
/** The relays Settlement has not received yet: the send of each, by outbox id. A second one would be refused. */
const relaysSent = shallowRef<ReadonlyMap<string, string>>(new Map())
/** The releases Settlement has not received yet: the send of each, by domain id. */
const releasesSent = shallowRef<ReadonlyMap<number, string>>(new Map())
/** The last try to read the list again failed, so the rows can lack what a new batch brought. */
const isStale = ref(false)

let service: WithdrawalService | null = null
// Only the latest load() call may write the list and the pause flag.
let loadRequest = 0
// The domain the rows on screen belong to.
let loadedDomainId: number | null = null
// The load request of the refresh that runs, and the refresh asked for meanwhile.
let refreshing: number | null = null
let refreshNext: (() => Promise<void>) | null = null
const takeNext = () => {
  const next = refreshNext
  refreshNext = null
  return next
}
// The node the sends are on their way to.
let sentTo = ''

/** Replaces the live service. Tests use it. */
export function setWithdrawalService(next: WithdrawalService | null) {
  service = next
  relaysSent.value = new Map()
  releasesSent.value = new Map()
  refreshing = null
  refreshNext = null
  isStale.value = false
}

/** The keys of the sends in `sent` that Settlement has received. */
async function receivedIn<K>(svc: WithdrawalService, sent: ReadonlyMap<K, string>): Promise<Set<K>> {
  const received = new Set<K>()
  for (const [key, hash] of sent) if (await svc.received(hash)) received.add(key)
  return received
}

const without = <K>(sent: ReadonlyMap<K, string>, received: Set<K>): ReadonlyMap<K, string> =>
  new Map([...sent].filter(([key]) => !received.has(key)))

const reasonOf = (err: unknown) => `The withdrawals could not be read${err instanceof Error ? `: ${err.message}` : '.'}`

function withdrawalService(): WithdrawalService {
  if (!service) {
    const settlement = SettlementService.getInstance()
    service = createWithdrawalService({
      gateway: GatewayService.getInstance(),
      reads: {
        isOutboxProcessed: (id) => settlement.isOutboxProcessed(id),
        getReleaseQueue: (domainId, page, size) => settlement.getReleaseQueue(domainId, page, size),
        getPauseState: () => settlement.getPauseState(),
        getFrontierHeight: () => settlement.getFrontierHeight(),
        getBatch: (domainId, batchId) => settlement.getBatch(domainId, batchId),
      },
    })
  }
  return service
}

/** The domain's withdrawals, or one recipient's, and the relay and release actions. */
export function useWithdrawals() {
  const wallet = useWalletProvider()

  // Another network can have a domain with the same id, and never receives the send.
  watch(
    useNetwork().currentNode,
    (node) => {
      if (node === sentTo) return
      sentTo = node
      relaysSent.value = new Map()
      releasesSent.value = new Map()
    },
    { immediate: true }
  )

  async function load(domainId: number, recipient: string | null) {
    const request = ++loadRequest
    error.value = null
    loadError.value = null
    // Rows of another domain never stay on screen, where a Relay click would send them to this one.
    if (loadedDomainId !== domainId) {
      withdrawals.value = []
      more.value = false
      relayPaused.value = false
      hasQueued.value = false
      loadedDomainId = domainId
    }
    isLoading.value = true
    try {
      const svc = withdrawalService()
      const list = await svc.list(domainId, recipient ?? undefined)
      const [paused, queued] = await Promise.all([svc.relayPaused(domainId), svc.hasQueued(domainId)])
      if (request !== loadRequest) return
      withdrawals.value = list.withdrawals
      more.value = list.more
      relayPaused.value = paused
      hasQueued.value = queued
      isStale.value = false
    } catch (err) {
      if (request !== loadRequest) return
      withdrawals.value = []
      more.value = false
      relayPaused.value = false
      hasQueued.value = false
      loadError.value = reasonOf(err)
    } finally {
      if (request === loadRequest) isLoading.value = false
    }
  }

  /**
   * Reads the rows on screen again, or a list that could not be read. It leaves the last send's hash
   * and error, and a read that fails keeps the rows: the caller refreshes again. A read can take longer
   * than a momentum, so the next one waits for it instead of taking its place.
   */
  async function refresh(domainId: number, recipient: string | null) {
    if (isLoading.value || loadedDomainId !== domainId) return
    if (refreshing === loadRequest) {
      refreshNext = () => refresh(domainId, recipient)
      return
    }
    const request = ++loadRequest
    refreshing = request
    takeNext()
    try {
      const svc = withdrawalService()
      // Read before the rest, which then shows what a received send did.
      const relays = await receivedIn(svc, relaysSent.value)
      const releases = await receivedIn(svc, releasesSent.value)
      const [list, paused, queued] = await Promise.all([
        svc.list(domainId, recipient ?? undefined),
        svc.relayPaused(domainId),
        svc.hasQueued(domainId),
      ])
      if (request !== loadRequest) return
      withdrawals.value = list.withdrawals
      more.value = list.more
      relayPaused.value = paused
      hasQueued.value = queued
      loadError.value = null
      isStale.value = false
      relaysSent.value = without(relaysSent.value, relays)
      releasesSent.value = without(releasesSent.value, releases)
    } catch (err) {
      if (request === loadRequest) {
        isStale.value = true
        // With no list on screen, the reason is, and it may be another one by now.
        if (loadError.value !== null) loadError.value = reasonOf(err)
      }
      console.error('Failed to refresh the withdrawals:', err)
    } finally {
      if (refreshing === request) refreshing = null
    }
    if (request === loadRequest) await takeNext()?.()
  }

  /** Reads only what a release depends on, for a page none of whose rows can change with a momentum. */
  async function refreshRelease(domainId: number) {
    if (isLoading.value || loadedDomainId !== domainId) return
    const request = loadRequest
    try {
      const svc = withdrawalService()
      const releases = await receivedIn(svc, releasesSent.value)
      const [paused, queued] = await Promise.all([svc.relayPaused(domainId), svc.hasQueued(domainId)])
      if (request !== loadRequest) return
      relayPaused.value = paused
      hasQueued.value = queued
      releasesSent.value = without(releasesSent.value, releases)
    } catch (err) {
      console.error('Failed to read the release queue:', err)
    }
  }

  async function relay(domainId: number, outboxId: string) {
    error.value = null
    lastHash.value = null
    const signer = wallet.address.value
    if (signer === null) {
      error.value = 'Connect a wallet first.'
      return
    }
    busyId.value = outboxId
    try {
      const hash = await withdrawalService().relay(domainId, outboxId, signer)
      lastHash.value = hash
      if (hash) relaysSent.value = new Map(relaysSent.value).set(outboxId, hash)
    } catch (err) {
      if (err instanceof RelayPausedError && domainId === loadedDomainId) relayPaused.value = true
      error.value = err instanceof Error ? err.message : 'The relay failed.'
    } finally {
      busyId.value = null
    }
  }

  async function release(domainId: number) {
    error.value = null
    lastHash.value = null
    const signer = wallet.address.value
    if (signer === null) {
      error.value = 'Connect a wallet first.'
      return
    }
    isReleasing.value = true
    try {
      const hash = await withdrawalService().release(domainId, signer)
      lastHash.value = hash
      if (hash) releasesSent.value = new Map(releasesSent.value).set(domainId, hash)
    } catch (err) {
      if (err instanceof RelayPausedError && domainId === loadedDomainId) relayPaused.value = true
      error.value = err instanceof Error ? err.message : 'The release failed.'
    } finally {
      isReleasing.value = false
    }
  }

  return {
    withdrawals,
    more,
    relayPaused,
    hasQueued,
    isLoading,
    busyId,
    isReleasing,
    error,
    loadError,
    lastHash,
    relaysSent,
    releasesSent,
    isStale,
    load,
    refresh,
    refreshRelease,
    relay,
    release,
  }
}
