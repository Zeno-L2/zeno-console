import { beforeAll, describe, expect, it } from 'vitest'
import { Address, QSR_ZTS, SettlementContract, TokenStandard, Zenon, settlement } from 'znn-typescript-sdk'
import type { AccountBlockTemplate } from 'znn-typescript-sdk'
import { NETWORK_RULES } from '../config'
import { actionFor } from './admin-actions'
import { AdminSendError, AdminService } from './admin-service'
import { SendUnconfirmedError, SignerMismatchError } from './wallet-provider'
import { SettlementWriteService } from './settlement-write-service'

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

const sighash = (name: string) => SettlementContract.abi.getSighash(name).replace(/^0x/, '')

const ADMIN = 'z1qadmin'
const RULES = { ...NETWORK_RULES[1], administrator: ADMIN }
const HASH = 'cd'.repeat(32)

interface PauseEntry {
  domainId: number
  submitPaused?: boolean
  relayPaused?: boolean
  submitEndHeight?: number
  relayEndHeight?: number
}

const BRIDGED = TokenStandard.fromCore(Buffer.alloc(10, 0x11))
const USER_TOKEN = TokenStandard.fromCore(Buffer.alloc(10, 0x22))
const UNKNOWN = TokenStandard.fromCore(Buffer.alloc(10, 0x33))
const BRIDGE_OWNER = 'z1qxemdeddedxdrydgexxxxxxxxxxxxxxxmqgr0d'
const USER_OWNER = 'z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7'
const ZNN_ASSET = '00'.repeat(22) + '14e66318c6318c6318c6'
const QSR_ASSET = settlement.assetIdFromZts(QSR_ZTS).toString()
const assetOf = (zts: TokenStandard) => settlement.assetIdFromZts(zts).toString()

function rig(owners: Record<string, string | null> = {}) {
  const sent: AccountBlockTemplate[] = []
  const storage = new MemoryStorage()
  const state = {
    published: { hash: HASH, address: ADMIN } as Record<string, unknown>,
    /** Runs at the start of each wallet send, so a test can throw. */
    wallet: (() => undefined) as () => void,
    pause: { global: null, domains: [] } as { global: PauseEntry | null; domains: PauseEntry[] },
    /** Pause states returned by successive reads; the last one repeats. */
    pauseReads: [] as { global: PauseEntry | null; domains: PauseEntry[] }[],
    reads: 0,
    frontier: 100,
    sleeps: [] as number[],
    /** What the node returns for the send, one entry per read; the last repeats. */
    receives: [{ received: true, refused: false }] as ({ received: boolean; refused?: boolean } | Error)[],
    receiveReads: 0,
    ownerReads: 0,
    /** What `getAssetInfo` answers; null when no limit is stored. */
    storedLimit: null as bigint | null,
    /** The domain and asset of each `getAssetInfo` read. */
    assetReads: [] as [number, string][],
    /** When set, `getAssetInfo` throws it. */
    assetReadError: null as Error | null,
  }
  const service = new AdminService({
    writer: new SettlementWriteService({ getZenon: () => Zenon.getInstance(), ensureInitialized: async () => undefined }),
    wallet: {
      send: async (t, signer) => {
        sent.push(t)
        state.wallet()
        const { hash, address } = state.published as { hash?: string; address?: string }
        if (address !== signer) {
          throw new SignerMismatchError('signer check', hash ?? '', address ?? null)
        }
        return state.published as never
      },
    },
    reads: {
      getPauseState: async () => {
        const next = state.pauseReads[Math.min(state.reads, state.pauseReads.length - 1)] ?? state.pause
        state.reads += 1
        return next as never
      },
      getFrontierHeight: async () => state.frontier,
      getAssetInfo: async (domainId, assetId) => {
        state.assetReads.push([domainId, assetId.toString()])
        if (state.assetReadError) throw state.assetReadError
        return state.storedLimit === null ? null : ({ maxBatchWithdrawal: state.storedLimit } as never)
      },
    },
    tokens: {
      getTokenOwner: async (zts) => {
        state.ownerReads += 1
        return owners[zts] ?? null
      },
    },
    ledger: {
      getSend: async () => {
        const next = state.receives[Math.min(state.receiveReads, state.receives.length - 1)]
        state.receiveReads += 1
        if (next instanceof Error) throw next
        return { createsInput: false, ...next }
      },
    },
    storage,
    now: () => 1234,
    sleep: async (ms) => {
      state.sleeps.push(ms)
    },
  })
  return { service, sent, storage, state }
}

beforeAll(() => Zenon.setChainID(1))

describe('AdminService', () => {
  const prices = { znnPerByteOfPayload: '100', znnPerByteOfState: '200', fallbackDelay: '60' }

  it('sends the method with the typed values and remembers them under the key', async () => {
    const { service, sent } = rig()
    const hash = await service.send(actionFor('SetPeripheryConfig'), prices, RULES)
    expect(hash).toBe(HASH)
    expect(Buffer.from(sent[0].data).toString('hex').startsWith(sighash('SetPeripheryConfig'))).toBe(true)
    const saved = await service.saved('SetPeripheryConfig')
    expect(saved).toMatchObject({ method: 'SetPeripheryConfig', texts: prices, sendHash: hash, sentAt: 1234 })
    expect(saved?.hash).toBe(settlement.settlementParamsHash('SetPeripheryConfig', { znnPerByteOfPayload: 100n, znnPerByteOfState: 200n, fallbackDelay: 60n }).toString())
  })

  it('sends the identical values again to execute, with the same hash', async () => {
    const { service, sent } = rig()
    await service.send(actionFor('SetPeripheryConfig'), prices, RULES)
    await service.send(actionFor('SetPeripheryConfig'), prices, RULES)
    expect(Buffer.from(sent[0].data).toString('hex')).toBe(Buffer.from(sent[1].data).toString('hex'))
  })

  it('sends nothing when the values do not parse', async () => {
    const { service, sent } = rig()
    await expect(service.send(actionFor('SetPeripheryConfig'), { znnPerByteOfPayload: 'x', znnPerByteOfState: '1', fallbackDelay: '60' }, RULES)).rejects.toThrow('whole number')
    expect(sent).toHaveLength(0)
  })

  it('keeps one saved proposal per key and forgets it on request', async () => {
    const { service } = rig()
    await service.send(actionFor('SetDomainConfig'), { domainId: '3', withdrawalDelay: '8640', runtimeUpgradeDelay: '17280' }, RULES)
    await service.send(actionFor('SetDomainConfig'), { domainId: '4', withdrawalDelay: '8640', runtimeUpgradeDelay: '17280' }, RULES)
    expect(await service.saved('SetDomainConfig/3')).not.toBeNull()
    expect(await service.saved('SetDomainConfig/4')).not.toBeNull()
    await service.forget('SetDomainConfig/3')
    expect(await service.saved('SetDomainConfig/3')).toBeNull()
  })

  it('pauses and resumes both scopes, globally and per domain', async () => {
    const { service, sent, state } = rig()
    state.pause = {
      global: { domainId: 0, submitPaused: true, submitEndHeight: 500 },
      domains: [{ domainId: 3, relayPaused: false }],
    }
    await service.pause({ domainId: 0, isGlobal: true, scope: settlement.PauseScope.PAUSE_SUBMIT, active: true }, RULES)
    await service.pause({ domainId: 3, isGlobal: false, scope: settlement.PauseScope.PAUSE_RELAY, active: false }, RULES)
    expect(sent).toHaveLength(2)
    for (const t of sent) expect(Buffer.from(t.data).toString('hex').startsWith(sighash('Pause'))).toBe(true)
    expect(Buffer.from(sent[0].data).toString('hex')).not.toBe(Buffer.from(sent[1].data).toString('hex'))
  })

  it('refuses a pause scope Settlement does not know', async () => {
    const { service, sent } = rig()
    await expect(service.pause({ domainId: 1, isGlobal: false, scope: 7, active: true }, RULES)).rejects.toThrow('Choose what to pause.')
    expect(sent).toHaveLength(0)
  })

  const relayPause = { domainId: 3, isGlobal: false, scope: settlement.PauseScope.PAUSE_RELAY, active: true }

  it('reports a send the wallet published from another address as refused and saves no proposal', async () => {
    const { service, state, sent } = rig()
    state.published = { hash: HASH, address: 'z1qother' }
    const err = await service.send(actionFor('SetPeripheryConfig'), prices, RULES).catch((e) => e)
    expect(err).toBeInstanceOf(AdminSendError)
    expect(err.sendHash).toBe(HASH)
    expect(err.message).toContain('z1qother')
    expect(err.message).toContain(ADMIN)
    expect(err.refused).toBe(true)
    expect(sent).toHaveLength(1)
    expect(await service.saved('SetPeripheryConfig')).toBeNull()
  })

  it('reports a send the console cannot confirm on its node as not refused and saves no proposal', async () => {
    const { service, state, sent } = rig()
    state.wallet = () => {
      throw new SendUnconfirmedError('not on the node', HASH)
    }
    const err = await service.send(actionFor('SetPeripheryConfig'), prices, RULES).catch((e) => e)
    expect(err).toBeInstanceOf(AdminSendError)
    expect(err.sendHash).toBe(HASH)
    expect(err.message).toBe('not on the node')
    expect(err.refused).toBe(false)
    expect(sent).toHaveLength(1)
    expect(await service.saved('SetPeripheryConfig')).toBeNull()
  })

  describe('a limit below the stored one', () => {
    const limit = (maxBatchWithdrawal: string) => ({ domainId: '1', assetId: ZNN_ASSET, maxBatchWithdrawal })

    it('refuses a lower limit before the wallet is asked', async () => {
      const { service, state, sent } = rig()
      state.storedLimit = 1000n
      await expect(service.send(actionFor('SetAssetConfig'), limit('999'), RULES)).rejects.toThrow(
        'Domain 1 holds a limit of 1000 base units for this asset, and Settlement refuses a lower one.'
      )
      expect(sent).toHaveLength(0)
    })

    it('sends an equal or higher limit', async () => {
      for (const next of ['1000', '1001']) {
        const { service, state, sent } = rig()
        state.storedLimit = 1000n
        await service.send(actionFor('SetAssetConfig'), limit(next), RULES)
        expect(sent).toHaveLength(1)
      }
    })

    it('reads the stored limit of the domain and asset it sets', async () => {
      const { service, state } = rig()
      await service.send(actionFor('SetAssetConfig'), { ...limit('5'), domainId: '7' }, RULES)
      expect(state.assetReads).toEqual([[7, ZNN_ASSET]])
    })

    it('sends nothing when the stored limit cannot be read', async () => {
      const { service, state, sent } = rig()
      state.assetReadError = new Error('node down')
      await expect(service.send(actionFor('SetAssetConfig'), limit('5'), RULES)).rejects.toThrow('node down')
      expect(sent).toHaveLength(0)
    })

    it('sends any in-bounds limit when none is stored', async () => {
      const { service, sent } = rig()
      await service.send(actionFor('SetAssetConfig'), limit('1'), RULES)
      expect(sent).toHaveLength(1)
    })
  })

  it('refuses a send that Settlement received and refused', async () => {
    const { service, state } = rig()
    state.receives = [{ received: true, refused: true }]
    const err = await service.send(actionFor('SetPeripheryConfig'), prices, RULES).catch((e) => e)
    expect(err).toBeInstanceOf(AdminSendError)
    expect(err.sendHash).toBe(HASH)
    expect(err.message).toContain('Settlement refused this send')
    expect(err.refused).toBe(true)
  })

  it('says what makes Settlement refuse a pause when it refuses one', async () => {
    const { service, state } = rig()
    state.receives = [{ received: true, refused: true }]
    const err = await service.pause({ domainId: 3, isGlobal: false, scope: 1, active: true }, RULES).catch((e) => e)
    expect(err.message).toBe(
      'Settlement refused this send, so nothing changed. It refuses a pause while one is in force and during the cooldown after it, and a resume while nothing is paused.'
    )
    expect(err.refused).toBe(true)
  })

  it('waits for the receive block before it resolves a send', async () => {
    const { service, state } = rig()
    state.receives = [{ received: false }, new Error('node down'), { received: true, refused: false }]
    expect(await service.send(actionFor('SetPeripheryConfig'), prices, RULES)).toBe(HASH)
    expect(state.receiveReads).toBe(3)
  })

  it('refuses a send whose receive block never shows, keeping the send hash', async () => {
    const { service, state } = rig()
    state.receives = [{ received: false }]
    const err = await service.send(actionFor('SetPeripheryConfig'), prices, RULES).catch((e) => e)
    expect(err).toBeInstanceOf(AdminSendError)
    expect(err.sendHash).toBe(HASH)
    expect(err.message).toContain('has not received this send')
    expect(err.refused).toBe(false)
    expect(state.receiveReads).toBe(6)
  })

  it('reports a pause the wallet published from another address as refused without reading the pause state', async () => {
    const { service, state, sent } = rig()
    state.published = { hash: HASH, address: 'z1qother' }
    await expect(service.pause(relayPause, RULES)).rejects.toBeInstanceOf(AdminSendError)
    expect(sent).toHaveLength(1)
    expect(state.reads).toBe(0)
  })

  it('resolves a pause once Settlement shows the scope', async () => {
    const { service, state } = rig()
    state.pauseReads = [{ global: null, domains: [] }, { global: null, domains: [{ domainId: 3, relayPaused: true, relayEndHeight: 500 }] }]
    expect(await service.pause(relayPause, RULES)).toBe(HASH)
    expect(state.reads).toBe(2)
    // One wait for the receive block, then one per pause read.
    expect(state.sleeps).toEqual([10000, 10000, 10000])
  })

  it('resolves a resume of a domain with no stored pause entry', async () => {
    const { service, state } = rig()
    state.pause = { global: null, domains: [] }
    expect(await service.pause({ ...relayPause, active: false }, RULES)).toBe(HASH)
    expect(state.reads).toBe(1)
  })

  it('does not report a pause as confirmed when Settlement refused it because the scope is already paused', async () => {
    const { service, state } = rig()
    state.pause = { global: null, domains: [{ domainId: 3, relayPaused: true, relayEndHeight: 500 }] }
    state.receives = [{ received: true, refused: true }]
    const err = await service.pause(relayPause, RULES).then(() => null, (e) => e)
    expect(err).toBeInstanceOf(AdminSendError)
    expect(err.sendHash).toBe(HASH)
  })

  it('does not report a resume as confirmed when Settlement refused it because no pause is in force', async () => {
    const { service, state } = rig()
    state.pause = { global: null, domains: [] }
    state.receives = [{ received: true, refused: true }]
    const err = await service.pause({ ...relayPause, active: false }, RULES).then(() => null, (e) => e)
    expect(err).toBeInstanceOf(AdminSendError)
    expect(err.sendHash).toBe(HASH)
  })

  it('refuses a pause that never shows, keeping the send hash', async () => {
    const { service, state } = rig()
    const err = await service.pause(relayPause, RULES).catch((e) => e)
    expect(err).toBeInstanceOf(AdminSendError)
    expect(err.sendHash).toBe(HASH)
    expect(err.message).toContain('does not show the change')
    expect(err.refused).toBe(false)
    expect(state.reads).toBe(6)
  })

  it('reports an unknown signer and saves no proposal when the wallet names none', async () => {
    const { service, state } = rig()
    state.published = { hash: HASH }
    const err = await service.send(actionFor('SetPeripheryConfig'), prices, RULES).catch((e) => e)
    expect(err).toBeInstanceOf(AdminSendError)
    expect(err.sendHash).toBe(HASH)
    expect(err.message).toContain('did not report which account signed')
    expect(err.refused).toBe(false)
    expect(await service.saved('SetPeripheryConfig')).toBeNull()
  })

  it('refuses a pause when the wallet names no signer, without reading the pause state', async () => {
    const { service, state } = rig()
    state.published = { hash: HASH }
    const err = await service.pause(relayPause, RULES).catch((e) => e)
    expect(err).toBeInstanceOf(AdminSendError)
    expect(err.refused).toBe(false)
    expect(state.reads).toBe(0)
  })

  it('confirms a global submit pause only from the global entry\'s submit flag', async () => {
    const { service, state } = rig()
    const request = { domainId: 0, isGlobal: true, scope: settlement.PauseScope.PAUSE_SUBMIT, active: true }
    state.pause = { global: { domainId: 0, relayPaused: true }, domains: [{ domainId: 0, submitPaused: true }] }
    await expect(service.pause(request, RULES)).rejects.toBeInstanceOf(AdminSendError)
    state.reads = 0
    state.pause = { global: { domainId: 0, submitPaused: true, submitEndHeight: 500 }, domains: [] }
    expect(await service.pause(request, RULES)).toBe(HASH)
    expect(state.reads).toBe(1)
  })

  it('does not confirm a pause shown for another domain', async () => {
    const { service, state } = rig()
    state.pause = { global: null, domains: [{ domainId: 4, relayPaused: true, relayEndHeight: 500 }] }
    await expect(service.pause(relayPause, RULES)).rejects.toBeInstanceOf(AdminSendError)
    expect(state.reads).toBe(6)
  })

  it('does not confirm a re-set that Settlement refused while the lapsed flag is still set', async () => {
    const { service, state } = rig()
    state.pause = { global: null, domains: [{ domainId: 3, relayPaused: true, relayEndHeight: 90 }] }
    await expect(service.pause(relayPause, RULES)).rejects.toBeInstanceOf(AdminSendError)
    expect(state.reads).toBe(6)
  })

  it('reads a global resume with no global entry as not paused', async () => {
    const { service, state } = rig()
    const request = { domainId: 0, isGlobal: true, scope: settlement.PauseScope.PAUSE_RELAY, active: false }
    expect(await service.pause(request, RULES)).toBe(HASH)
    expect(state.reads).toBe(1)
  })

  describe('asset limits', () => {
    const limit = (asset: string) => ({ domainId: '3', assetId: asset, maxBatchWithdrawal: '1000' })
    const owners = { [BRIDGED.toString()]: BRIDGE_OWNER, [USER_TOKEN.toString()]: USER_OWNER }

    it('sends a limit for ZNN and QSR without reading a token', async () => {
      const { service, sent, state } = rig(owners)
      await service.send(actionFor('SetAssetConfig'), limit(ZNN_ASSET), RULES)
      await service.send(actionFor('SetAssetConfig'), limit(QSR_ASSET), RULES)
      expect(sent).toHaveLength(2)
      expect(state.ownerReads).toBe(0)
    })

    it('sends a limit for a token an embedded contract owns', async () => {
      const { service, sent } = rig(owners)
      await service.send(actionFor('SetAssetConfig'), limit(assetOf(BRIDGED)), RULES)
      expect(sent).toHaveLength(1)
    })

    it('refuses a user-issued token before the wallet and saves nothing', async () => {
      const { service, sent, storage } = rig(owners)
      const asset = assetOf(USER_TOKEN)
      await expect(service.send(actionFor('SetAssetConfig'), limit(asset), RULES)).rejects.toThrow(/user-issued token/)
      expect(sent).toHaveLength(0)
      expect(await service.saved(`SetAssetConfig/3/${asset}`)).toBeNull()
      expect(storage.data.size).toBe(0)
    })

    it('passes a token owned by any embedded contract address and refuses one owned by a user address', async () => {
      const embedded = 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp'
      const { service, sent } = rig({ [BRIDGED.toString()]: embedded, [USER_TOKEN.toString()]: USER_OWNER })
      await service.send(actionFor('SetAssetConfig'), limit(assetOf(BRIDGED)), RULES)
      expect(sent).toHaveLength(1)
      await expect(service.send(actionFor('SetAssetConfig'), limit(assetOf(USER_TOKEN)), RULES)).rejects.toThrow(/user-issued token/)
      expect(sent).toHaveLength(1)
    })

    it('refuses an owner whose class byte is neither the user byte nor the contract byte', async () => {
      const odd = Address.fromCore(Buffer.concat([Buffer.from([2]), Buffer.alloc(19, 7)])).toString()
      const { service, sent } = rig({ [USER_TOKEN.toString()]: odd })
      await expect(service.send(actionFor('SetAssetConfig'), limit(assetOf(USER_TOKEN)), RULES)).rejects.toThrow(/user-issued token/)
      expect(sent).toHaveLength(0)
    })

    it('refuses a user-issued token on every send, so execute is refused as well as propose', async () => {
      const { service, sent } = rig(owners)
      const asset = assetOf(USER_TOKEN)
      for (let i = 0; i < 2; i++) {
        await expect(service.send(actionFor('SetAssetConfig'), limit(asset), RULES)).rejects.toThrow(/user-issued token/)
      }
      expect(sent).toHaveLength(0)
    })

    it('refuses a non-canonical asset id before reading an owner', async () => {
      const { service, sent, state } = rig(owners)
      await expect(service.send(actionFor('SetAssetConfig'), limit('11'.repeat(32)), RULES)).rejects.toThrow(/22 zero bytes then the ZTS bytes/)
      expect(sent).toHaveLength(0)
      expect(state.ownerReads).toBe(0)
    })

    it('does not apply the embedded-owned check to other methods', async () => {
      const { service, sent, state } = rig(owners)
      await service.send(actionFor('SetPeripheryConfig'), { znnPerByteOfPayload: '1', znnPerByteOfState: '1', fallbackDelay: '60' }, RULES)
      expect(sent).toHaveLength(1)
      expect(state.ownerReads).toBe(0)
    })

    it('stops at a value that does not parse, before reading an owner', async () => {
      const { service, sent, state } = rig(owners)
      await expect(service.send(actionFor('SetAssetConfig'), { ...limit(assetOf(USER_TOKEN)), maxBatchWithdrawal: 'x' }, RULES)).rejects.toThrow(/whole number/)
      expect(sent).toHaveLength(0)
      expect(state.ownerReads).toBe(0)
    })

    it('refuses an unknown token and sends nothing', async () => {
      const { service, sent } = rig(owners)
      await expect(service.send(actionFor('SetAssetConfig'), limit(assetOf(UNKNOWN)), RULES)).rejects.toThrow(/No token/)
      expect(sent).toHaveLength(0)
    })
  })
})
