import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hash, QSR_ZTS, SETTLEMENT_ADDRESS, TokenStandard, ZNN_ZTS, settlement } from 'znn-typescript-sdk'
import { AccountService } from '../account-service'
import { SettlementService } from '../settlement-service'
import { CUSTODY_TOKEN_LIMIT, useCustody } from './useCustody'
import { useNetwork } from './useNetwork'

const znnId = settlement.assetIdFromZts(ZNN_ZTS)
const qsrId = settlement.assetIdFromZts(QSR_ZTS)
const otherId = Hash.parse('00'.repeat(22) + '01'.repeat(10))

const entries = (assetId: Hash, count: number) => Array.from({ length: count }, () => ({ assetId }))
const info = (domainId: number, assetId: Hash) => ({ domainId, assetId, totalDeposited: 5n }) as never

function serve(queue: Hash[], knownAssets: Hash[]) {
  const getReleaseQueue = vi.fn(async (_domain: number, page: number, size: number) => ({
    list: queue.slice(page * size, (page + 1) * size).map((assetId) => ({ assetId })),
  }))
  const getAssetInfo = vi.fn(async (domainId: number, assetId: Hash) =>
    knownAssets.some((a) => a.toString() === assetId.toString()) ? info(domainId, assetId) : null
  )
  vi.spyOn(SettlementService, 'getInstance').mockReturnValue({ getReleaseQueue, getAssetInfo } as never)
  return { getReleaseQueue, getAssetInfo }
}

/** Settlement's own account on L1, with a balance of each token. */
function hold(balances: [TokenStandard, bigint][]) {
  const balanceInfoMap = Object.fromEntries(balances.map(([zts, balance]) => [zts.toString(), { balance }]))
  const getAccountInfo = vi.fn(async () => ({ balanceInfoMap }))
  vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getAccountInfo } as never)
  return getAccountInfo
}

describe('useCustody', () => {
  beforeEach(() => void hold([]))
  afterEach(() => vi.restoreAllMocks())

  it('lists a token Settlement holds in the domains that have an entry for it, though none waits for release', async () => {
    const other = settlement.ztsFromAssetId(otherId)
    const { getAssetInfo } = serve([], [znnId, otherId])
    const known = getAssetInfo.getMockImplementation()!
    getAssetInfo.mockImplementation(async (domainId, assetId) => (domainId === 4 && assetId.toString() === otherId.toString() ? null : known(domainId, assetId)))
    const getAccountInfo = hold([[ZNN_ZTS, 5n], [QSR_ZTS, 0n], [other, 5n]])
    const custody = useCustody()
    await custody.load([3, 4])
    expect(getAccountInfo).toHaveBeenCalledWith(SETTLEMENT_ADDRESS.toString())
    expect(custody.rows.value.map((r) => [r.domainId, r.zts])).toEqual([
      [3, ZNN_ZTS.toString()],
      [3, other.toString()],
      [4, ZNN_ZTS.toString()],
    ])
    expect(getAssetInfo).toHaveBeenCalledTimes(6)
    expect(custody.coverage.value).toBe('all')
  })

  it('looks up a limited number of tokens, those held now first, and says when it holds more', async () => {
    const tokens = Array.from({ length: CUSTODY_TOKEN_LIMIT + 1 }, (_, i) => TokenStandard.fromCore(Buffer.from((i + 1).toString(16).padStart(20, '0'), 'hex')))
    const { getAssetInfo } = serve([], [])
    hold(tokens.map((zts, i) => [zts, i === CUSTODY_TOKEN_LIMIT ? 5n : 0n]))
    const custody = useCustody()
    await custody.load([3])
    const asked = getAssetInfo.mock.calls.slice(2).map(([, id]) => settlement.ztsFromAssetId(id).toString())
    expect(asked).toEqual([tokens[CUSTODY_TOKEN_LIMIT], ...tokens.slice(0, CUSTODY_TOKEN_LIMIT - 1)].map(String))
    // The one that is left out is one it held once.
    expect(custody.coverage.value).toBe('all')
    hold(tokens.map((zts) => [zts, 5n]))
    await custody.load([3])
    expect(custody.coverage.value).toBe('more')

    // ZNN and QSR take none of these places.
    hold([[ZNN_ZTS, 5n], [QSR_ZTS, 5n], ...tokens.slice(1).map((zts): [TokenStandard, bigint] => [zts, 5n])])
    getAssetInfo.mockClear()
    await custody.load([3])
    expect(getAssetInfo).toHaveBeenCalledTimes(2 + CUSTODY_TOKEN_LIMIT)
    expect(custody.coverage.value).toBe('all')
  })

  it("keeps the other rows when Settlement's account cannot be read, and says so", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    serve([otherId], [znnId, otherId])
    vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getAccountInfo: vi.fn().mockRejectedValue(new Error('no answer')) } as never)
    const custody = useCustody()
    await custody.load([3])
    expect(custody.rows.value.map((r) => r.assetId)).toEqual([znnId.toString(), otherId.toString()])
    expect(custody.error.value).toBeNull()
    expect(custody.coverage.value).toBe('unread')
    hold([])
    await custody.load([3])
    expect(custody.coverage.value).toBe('all')
  })

  it('counts release queue entries per asset across pages of 100', async () => {
    const queue = [...entries(otherId, 120), ...entries(znnId, 30)].map((e) => e.assetId)
    const { getReleaseQueue } = serve(queue, [znnId, qsrId, otherId])
    const custody = useCustody()
    await custody.load([3])
    expect(getReleaseQueue.mock.calls.map(([, page, size]) => [page, size])).toEqual([
      [0, 100],
      [1, 100],
    ])
    const depth = Object.fromEntries(custody.rows.value.map((r) => [r.assetId, r.queueDepth]))
    expect(depth[otherId.toString()]).toBe(120)
    expect(depth[znnId.toString()]).toBe(30)
    expect(depth[qsrId.toString()]).toBe(0)
    expect(custody.rows.value.find((r) => r.assetId === znnId.toString())?.zts).toBe(ZNN_ZTS.toString())
    expect(custody.error.value).toBeNull()
  })

  it('drops a row whose asset info is null', async () => {
    serve([otherId, otherId], [znnId])
    const custody = useCustody()
    await custody.load([3])
    expect(custody.rows.value.map((r) => r.assetId)).toEqual([znnId.toString()])
  })

  it('reads every domain it is given', async () => {
    const { getAssetInfo } = serve([], [znnId, qsrId])
    const custody = useCustody()
    await custody.load([3, 4])
    expect(custody.rows.value.map((r) => r.domainId).sort()).toEqual([3, 3, 4, 4])
    expect(getAssetInfo).toHaveBeenCalledTimes(4)
  })

  it('records the error and leaves loading when a read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(SettlementService, 'getInstance').mockReturnValue({
      getReleaseQueue: vi.fn().mockRejectedValue(new Error('node unreachable')),
    } as never)
    const custody = useCustody()
    await custody.load([3])
    expect(custody.error.value).toBe('node unreachable')
    expect(custody.isLoading.value).toBe(false)
    expect(custody.rows.value).toEqual([])
    expect(custody.isLoaded.value).toBe(false)

    serve([], [])
    await custody.load([3])
    expect([custody.rows.value, custody.isLoaded.value]).toEqual([[], true])
  })

  it('counts as read only for the domains and the node it was read from', async () => {
    const { getAssetInfo } = serve([], [znnId])
    const custody = useCustody()
    /** Whether the rows count as read while a load runs, and after it. */
    const during = async (domainIds: number[]) => {
      const loading = custody.load(domainIds)
      const before = custody.isLoaded.value
      await loading
      return [before, custody.isLoaded.value]
    }
    expect(await during([3])).toEqual([false, true])
    expect(await during([3])).toEqual([true, true])
    expect(await during([4])).toEqual([false, true])
    expect(await during([3, 4])).toEqual([false, true])
    useNetwork().currentNode.value = 'ws://another.example:35998'
    expect(await during([3, 4])).toEqual([false, true])

    // A read that fails leaves the rows of another domain unread.
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    getAssetInfo.mockRejectedValue(new Error('node unreachable'))
    expect(await during([4])).toEqual([false, false])
  })
})
