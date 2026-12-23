import { ref } from 'vue'
import { AccountService } from '../account-service'
import { settlement, QSR_ZTS, SETTLEMENT_ADDRESS, TokenStandard, ZNN_ZTS } from 'znn-typescript-sdk'
import type { Hash, SettlementAssetInfo } from 'znn-typescript-sdk'
import { SettlementService } from '../settlement-service'
import { useNetwork } from './useNetwork'

const QUEUE_PAGE_SIZE = 100

export interface CustodyRow {
  domainId: number
  assetId: string
  zts: string
  info: SettlementAssetInfo
  /** Entries in the domain's release queue that pay out this asset. */
  queueDepth: number
}

/** Counts the domain's release queue entries per asset, a page of 100 at a time. */
async function queueCounts(service: SettlementService, domainId: number) {
  const assets = new Map<string, { id: Hash; count: number }>()
  for (let page = 0; ; page++) {
    const queue = await service.getReleaseQueue(domainId, page, QUEUE_PAGE_SIZE)
    for (const entry of queue.list) {
      const key = entry.assetId.toString()
      const seen = assets.get(key)
      if (seen) seen.count++
      else assets.set(key, { id: entry.assetId, count: 1 })
    }
    if (queue.list.length < QUEUE_PAGE_SIZE) return assets
  }
}

/** At most this many tokens are looked up in each domain, besides ZNN, QSR and those in its release queue. */
export const CUSTODY_TOKEN_LIMIT = 20

/** Whether the rows cover every token Settlement holds, or it holds `more`, or its account is `unread`. */
export type CustodyCoverage = 'all' | 'more' | 'unread'

/**
 * The other tokens Settlement's own account has held, those it holds now
 * first. The node lists no domain's assets, so each domain is asked for
 * each token.
 */
async function heldTokens(): Promise<{ ids: Hash[]; coverage: CustodyCoverage }> {
  try {
    const info = await AccountService.getInstance().getAccountInfo(SETTLEMENT_ADDRESS.toString())
    const others = Object.entries(info?.balanceInfoMap ?? {})
      .filter(([zts]) => zts !== ZNN_ZTS.toString() && zts !== QSR_ZTS.toString())
      .sort(([, a], [, b]) => Number(b.balance > 0n) - Number(a.balance > 0n))
    const ids = others.slice(0, CUSTODY_TOKEN_LIMIT).map(([zts]) => settlement.assetIdFromZts(TokenStandard.parse(zts)))
    return { ids, coverage: others.slice(CUSTODY_TOKEN_LIMIT).some(([, { balance }]) => balance > 0n) ? 'more' : 'all' }
  } catch (err) {
    // The other rows do not need it.
    console.error("Failed to read Settlement's account:", err)
    return { ids: [], coverage: 'unread' }
  }
}

async function domainRows(service: SettlementService, domainId: number, held: Hash[]): Promise<CustodyRow[]> {
  const counts = await queueCounts(service, domainId)
  const wanted = new Map<string, Hash>()
  for (const zts of [ZNN_ZTS, QSR_ZTS]) {
    const id = settlement.assetIdFromZts(zts)
    wanted.set(id.toString(), id)
  }
  for (const [key, { id }] of counts) wanted.set(key, id)
  for (const id of held) wanted.set(id.toString(), id)

  const rows = await Promise.all(
    [...wanted].map(async ([key, id]): Promise<CustodyRow | null> => {
      const info = await service.getAssetInfo(domainId, id)
      if (!info) return null
      return {
        domainId,
        assetId: key,
        zts: settlement.ztsFromAssetId(id).toString(),
        info,
        queueDepth: counts.get(key)?.count ?? 0,
      }
    })
  )
  return rows.filter((row): row is CustodyRow => row !== null)
}

/** The custody Settlement holds per domain and asset, with the release queue depth. */
export function useCustody() {
  const rows = ref<CustodyRow[]>([])
  const coverage = ref<CustodyCoverage>('all')
  /** The rows have been read for the domains asked for, from the node in use. Before that they say nothing. */
  const isLoaded = ref(false)
  const isLoading = ref(false)
  const error = ref<string | null>(null)
  // Only the latest load may write state.
  let requestId = 0
  const { currentNode } = useNetwork()
  const sourceOf = (domainIds: number[]) => `${currentNode.value} ${domainIds.join()}`
  /** The source of the rows. */
  let readFrom: string | null = null

  async function load(domainIds: number[]) {
    const id = ++requestId
    if (sourceOf(domainIds) !== readFrom) isLoaded.value = false
    isLoading.value = true
    error.value = null
    try {
      const service = SettlementService.getInstance()
      const held = await heldTokens()
      const perDomain = await Promise.all(domainIds.map((d) => domainRows(service, d, held.ids)))
      if (id !== requestId) return
      rows.value = perDomain.flat()
      coverage.value = held.coverage
      isLoaded.value = true
      readFrom = sourceOf(domainIds)
    } catch (err) {
      if (id !== requestId) return
      error.value = err instanceof Error ? err.message : 'Failed to load custody'
      console.error('Failed to load custody:', err)
    } finally {
      if (id === requestId) isLoading.value = false
    }
  }

  return { rows, coverage, isLoaded, isLoading, error, load }
}
