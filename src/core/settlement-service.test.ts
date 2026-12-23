import { describe, expect, it } from 'vitest'
import { Hash } from 'znn-typescript-sdk'
import { fakeZenonService, fixture } from '../../test/rpc-fixture'
import { BATCH_U64_FIELDS, SettlementService } from './settlement-service'

describe('SettlementService', () => {
  const make = (overrides: Record<string, unknown> = {}) => {
    const { service, calls } = fakeZenonService(1000, overrides)
    return { settlement: new SettlementService(service), calls }
  }

  it('lists domains as models', async () => {
    const { settlement } = make()
    const domains = await settlement.getDomains()
    expect(domains.count).toBe(fixture.allDomains.count)
    expect(domains.list[0].domainId).toBe(fixture.allDomains.list[0].domainId)
    expect(domains.list[0].stfSpecHash.toString()).toBe(fixture.allDomains.list[0].stfSpecHash)
  })

  it('says in plain words that a node does not know Settlement, and passes every other error on', async () => {
    const refusing = (error: unknown) => {
      const { service } = fakeZenonService()
      const answer = async () => {
        throw error
      }
      // Every member is a read, except the one that would make the API a promise.
      const settlement = new Proxy({}, { get: (_, name) => (name === 'then' ? undefined : answer) })
      const zenon = { embedded: { settlement } }
      return new SettlementService({ ...service, getZenon: () => zenon as never })
    }
    const hash = Hash.parse('ab'.repeat(32))
    const reads = (s: SettlementService) => [
      s.getDomain(1), s.getDomains(), s.getBatch(1, 1n), s.getBatches(1), s.getPauseState(), s.getPeripheryConfig(), s.getExecutorSet(),
      s.getFeeInfo(), s.getAssetInfo(1, hash), s.getReleaseQueue(1), s.isOutboxProcessed(hash), s.getTimeChallenges(),
      s.getChunkedInputRecord(1, fixture.chunkedInputRecord.caller, hash), s.getChunkedInputRecords(1, fixture.chunkedInputRecord.caller),
    ]
    const missing = Object.assign(new Error('the method does not exist/is not available'), { code: -32601 })
    const said = (await Promise.allSettled(reads(refusing(missing)))).map((r) => r.status === 'rejected' && r.reason.message)
    expect(said).toHaveLength(14)
    expect(new Set(said)).toEqual(new Set(['This node does not know Settlement. Its version may be too old, so choose another node in the top bar.']))
    for (const other of [Object.assign(new Error('internal error'), { code: -32603 }), new Error('Timeout after 8 seconds'), null]) {
      await expect(refusing(other).getDomains()).rejects.toBe(other)
    }
  })

  it('reads the pause state, prices, executors and fees', async () => {
    const { settlement } = make()
    const pause = await settlement.getPauseState()
    expect(pause.global?.submitPaused).toBe(true)
    expect(pause.domains[0].relayPaused).toBe(true)
    const periphery = await settlement.getPeripheryConfig()
    expect(periphery?.znnPerByteOfPayload).toBe(100n)
    expect(periphery?.fallbackDelay).toBe(60)
    expect((await settlement.getExecutorSet()).list[0].pillarName).toBe('pillar-one')
    expect((await settlement.getFeeInfo()).totalFeesCollected).toBe(1000n)
  })

  it('returns null prices before the first SetPeripheryConfig', async () => {
    const { settlement } = make({ 'embedded.settlement.getPeripheryConfig': null })
    expect(await settlement.getPeripheryConfig()).toBeNull()
  })

  it('reads time challenges with their due height', async () => {
    const { settlement } = make()
    const challenges = await settlement.getTimeChallenges()
    expect(challenges.list[0].dueHeight).toBe(1800)
    expect(challenges.list[0].methodName).toMatch(/^SetAssetConfig\/3\//)
  })

  it('reads one chunked-input record by caller and payload hash', async () => {
    const { settlement, calls } = make()
    const record = fixture.chunkedInputRecord
    const found = await settlement.getChunkedInputRecord(3, record.caller, Hash.parse(record.payloadHash))
    expect(found?.payloadHash.toString()).toBe(record.payloadHash)
    const call = calls.find((c) => c.method === 'embedded.settlement.getChunkedInputRecord')
    expect(call?.params).toEqual([3, record.caller, record.payloadHash])
  })

  it('passes a caller address and paging through to the node', async () => {
    const { settlement, calls } = make()
    const caller = fixture.chunkedInputRecord.caller
    const records = await settlement.getChunkedInputRecords(3, caller, 1, 5)
    expect(records.list[0].payloadHash.toString()).toBe(fixture.chunkedInputRecord.payloadHash)
    const call = calls.find((c) => c.method === 'embedded.settlement.getChunkedInputRecordsByCaller')
    expect(call?.params).toEqual([3, caller, 1, 5])
  })

  it('reads an asset, the release queue and outbox processing', async () => {
    const { settlement } = make()
    const asset = await settlement.getAssetInfo(3, Hash.parse(fixture.assetInfo.assetId))
    expect(asset?.totalDeposited).toBe(400n)
    expect((await settlement.getReleaseQueue(3)).count).toBe(1)
    expect(await settlement.isOutboxProcessed(Hash.parse('00'.repeat(32)))).toBe(false)
  })

  it('reports the frontier height', async () => {
    const { settlement } = make()
    expect(await settlement.getFrontierHeight()).toBe(1000)
  })

  it('treats an empty domain list as no domains', async () => {
    const { settlement } = make({ 'embedded.settlement.getAllDomains': fixture.emptyDomains })
    expect((await settlement.getDomains()).list).toEqual([])
  })

  describe('getBatch', () => {
    const GET_BATCH = 'embedded.settlement.getBatch'

    it('asks the node for a batch by its number and refuses an id above 2^53 - 1', async () => {
      const five = make({ [GET_BATCH]: { ...fixture.batch, domainId: 1, batchId: 5 } })
      expect((await five.settlement.getBatch(1, 5n))?.batchId).toBe(5)
      expect(five.calls.filter((c) => c.method === GET_BATCH).map((c) => c.params)).toEqual([[1, 5]])

      const top = make({ [GET_BATCH]: { ...fixture.batch, domainId: 1, batchId: 9007199254740991 } })
      expect((await top.settlement.getBatch(1, 2n ** 53n - 1n))?.batchId).toBe(9007199254740991)
      expect(top.calls.filter((c) => c.method === GET_BATCH).map((c) => c.params)).toEqual([[1, 9007199254740991]])

      const over = make({ [GET_BATCH]: { ...fixture.batch, batchId: 9007199254740992 } })
      await expect(over.settlement.getBatch(1, 2n ** 53n)).rejects.toThrow(/9007199254740991/)
      expect(over.calls.filter((c) => c.method === GET_BATCH)).toEqual([])

      const none = make({ [GET_BATCH]: null })
      expect(await none.settlement.getBatch(1, 5n)).toBeNull()
    })

    it('refuses a record whose u64 fields are not safe integers', async () => {
      const FIELDS = ['batchId', 'firstInputSeq', 'lastInputSeq', 'submittedAtHeight', 'finalizeAtHeight'] as const
      expect([...BATCH_U64_FIELDS]).toEqual([...FIELDS])
      for (const field of FIELDS) {
        const { settlement } = make({ [GET_BATCH]: { ...fixture.batch, batchId: 1, [field]: 2 ** 53 } })
        await expect(settlement.getBatch(1, 1n), field).rejects.toThrow(new RegExp(field))
      }
      const { settlement } = make({ [GET_BATCH]: { ...fixture.batch, batchId: 1, firstInputSeq: 1.5 } })
      await expect(settlement.getBatch(1, 1n)).rejects.toThrow(/firstInputSeq/)
    })

    it('refuses a record for another batch than the one asked for', async () => {
      const { settlement } = make()
      await expect(settlement.getBatch(1, 3n)).rejects.toThrow(/answered batch 1 for batch 3/)
      const same = make({ [GET_BATCH]: { ...fixture.batch, domainId: 1 } })
      expect((await same.settlement.getBatch(1, 1n))?.batchId).toBe(1)
    })

    it('refuses a record for another domain than the one asked for', async () => {
      const { settlement } = make({ [GET_BATCH]: { ...fixture.batch, domainId: 2, batchId: 1 } })
      await expect(settlement.getBatch(1, 1n)).rejects.toThrow(/answered domain 2 for domain 1/)
    })
  })
})
