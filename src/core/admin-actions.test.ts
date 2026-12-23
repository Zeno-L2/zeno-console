import { describe, expect, it } from 'vitest'
import { Hash, SettlementTimeChallenge, settlement } from 'znn-typescript-sdk'
import { registerProblem } from './admin-actions'
import { NETWORK_RULES } from '../config'
import { TIMED_ACTIONS, actionFor, canExecute, delayText, evaluateProposal, executeProblem, hashOf, runtimeConfigProblem } from './admin-actions'

const R1 = NETWORK_RULES[1]
const R69 = NETWORK_RULES[69]

const ASSET = '00'.repeat(22) + '14e66318c6318c6318c6'

const DEFAULT_HEX =
  '0001' + '00002000' + '0000000005f5e100' + '00001000' + '00008000' + '00004000' + '0040' + '00000400' + '04' + '0020' + '00040000' + '00'
const defaultConfig = () => settlement.decodeRuntimeConfig(Uint8Array.from(Buffer.from(DEFAULT_HEX, 'hex')))
const configHex = (over: Partial<settlement.RuntimeConfig>) =>
  Buffer.from(settlement.encodeRuntimeConfig({ ...defaultConfig(), ...over })).toString('hex')

const challenge = (methodName: string, paramsHash: string, due: number, expires = due + 1000, isExpired = false) =>
  new SettlementTimeChallenge(methodName, Hash.parse(paramsHash), due - 100, due, expires, isExpired)

describe('admin actions', () => {
  it('offers exactly the five time-challenged methods and no escape hatch', () => {
    expect(TIMED_ACTIONS.map((a) => a.method).sort()).toEqual(
      [
        'RegisterDomain',
        'SetApprovedDAModes',
        'SetAssetConfig',
        'SetDomainConfig',
        'SetPeripheryConfig',
      ]
    )
  })

  describe('parsing', () => {
    it('parses the periphery prices', () => {
      const a = actionFor('SetPeripheryConfig')
      expect(a.parse({ znnPerByteOfPayload: '100', znnPerByteOfState: '200', fallbackDelay: '60' }, R1)).toEqual({
        znnPerByteOfPayload: 100n,
        znnPerByteOfState: 200n,
        fallbackDelay: 60n,
      })
      expect(() => a.parse({ znnPerByteOfPayload: '-1', znnPerByteOfState: '2', fallbackDelay: '60' }, R1)).toThrow('The payload price must be a whole number.')
      expect(() => a.parse({ znnPerByteOfPayload: '1', znnPerByteOfState: '', fallbackDelay: '60' }, R1)).toThrow('The state price')
      expect(() => a.parse({ znnPerByteOfPayload: '1', znnPerByteOfState: '2', fallbackDelay: '' }, R1)).toThrow(/The fallback delay/)
    })

    it('bounds the fallback delay by the network and refuses it on an unknown network', () => {
      const a = actionFor('SetPeripheryConfig')
      const t = (delay: string) => ({ znnPerByteOfPayload: '1', znnPerByteOfState: '2', fallbackDelay: delay })
      for (const ok of ['60', '2160']) expect(() => a.parse(t(ok), R1)).not.toThrow()
      for (const bad of ['59', '2161']) {
        expect(() => a.parse(t(bad), R1)).toThrow('The fallback delay must be from 60 to 2160 momentums on this network.')
      }
      for (const ok of ['6', '15']) expect(() => a.parse(t(ok), R69)).not.toThrow()
      expect(() => a.parse(t('16'), R69)).toThrow(/from 6 to 15/)
      expect(() => a.parse(t('60'), null)).toThrow("The console does not know this network's FallbackDelayMin and FallbackDelayMax, so it cannot check T.")
    })

    describe('values Settlement refuses', () => {
      const delays = (withdrawalDelay: string, runtimeUpgradeDelay: string) => ({ domainId: '3', withdrawalDelay, runtimeUpgradeDelay })
      const set = actionFor('SetDomainConfig')

      it('bounds the withdrawal delay and the runtime upgrade delay of a domain by the network', () => {
        for (const bad of ['8639', '120961']) expect(() => set.parse(delays(bad, '120960'), R1)).toThrow(/The withdrawal delay must be from 8640 to 120960/)
        for (const ok of ['8640', '120960']) expect(() => set.parse(delays(ok, '120960'), R1)).not.toThrow()
        for (const bad of ['17279', '120961']) expect(() => set.parse(delays('8640', bad), R1)).toThrow(/The runtime upgrade delay must be from 17280 to 120960/)
        expect(() => set.parse(delays('20000', '19999'), R1)).toThrow(/from 20000 to 120960/)
        expect(() => set.parse(delays('20000', '20000'), R1)).not.toThrow()
        expect(() => set.parse(delays('29', '60'), R69)).toThrow(/from 30 to 120960/)
        expect(() => set.parse(delays('30', '60'), R69)).not.toThrow()
        expect(() => set.parse(delays('30', '59'), R69)).toThrow(/from 60 to 120960/)
        expect(() => set.parse(delays('30', '60'), null)).toThrow("The console does not know this network's WithdrawalDelayMin and MinRuntimeUpgradeDelay, so it cannot check the delays.")
      })

      it('refuses what RegisterDomain refuses before the runtime config and the delays', () => {
        const a = actionFor('RegisterDomain')
        const texts = (over: Record<string, string> = {}) => {
          const t = Object.fromEntries(a.fields.map((f) => [f.key, f.default ?? '']))
          return Object.assign(t, { domainId: '3', genesisStateRoot: 'ab'.repeat(32), withdrawalDelay: '100800', runtimeUpgradeDelay: '110000' }, over)
        }
        expect(() => a.parse(texts({ domainId: '0' }), R1)).toThrow('Domain id 0 is reserved; Settlement refuses it.')
        const fixed: [string, string, string][] = [
          ['domainClass', '1', 'domainClass must be 0 (EXECUTION); Settlement accepts no other value.'],
          ['inputSource', '1', 'inputSource must be 0 (L1_NATIVE); Settlement accepts no other value.'],
          ['execProfile', '2', 'execProfile must be 0 (ATTESTATION); Settlement accepts no other value.'],
          ['foreignProfile', '1', 'foreignProfile must be 0 (NONE); Settlement accepts no other value.'],
          ['finalityModel', '2', 'finalityModel must be 0 (DELAY); Settlement accepts no other value.'],
          ['status', '2', 'status 2 is not one Settlement accepts.'],
          ['proposerPolicy', '1', 'proposerPolicy 1 is not one Settlement accepts.'],
          ['runtimeKind', '2', 'runtimeKind 2 is not one Settlement accepts.'],
          ['profileConfig', '00', 'profileConfig must be empty.'],
          ['chainBinding', '00', 'chainBinding must be empty.'],
        ]
        for (const [field, value, message] of fixed) expect(() => a.parse(texts({ [field]: value }), R1), field).toThrow(message)
        expect(() => a.parse(texts({ proposerPolicy: '3', runtimeKind: '1' }), R1)).not.toThrow()
        expect(() => a.parse(texts({ withdrawalDelay: '8639' }), R1)).toThrow(/The withdrawal delay must be from 8640/)
        expect(() => a.parse(texts({ runtimeUpgradeDelay: '17279', withdrawalDelay: '8640' }), R1)).toThrow(/The runtime upgrade delay must be from 17280/)
      })

      it('bounds an asset limit by the floor and the ceiling', () => {
        const a = actionFor('SetAssetConfig')
        const t = (limit: string) => ({ domainId: '1', assetId: '00'.repeat(22) + '14e66318c6318c6318c6', maxBatchWithdrawal: limit })
        for (const bad of ['0', '100000000000001']) expect(() => a.parse(t(bad), R1)).toThrow(/The limit must be from 1 to 100000000000000/)
        for (const ok of ['1', '100000000000000']) expect(() => a.parse(t(ok), R1)).not.toThrow()
      })

      it('accepts only DA mode 0, listed once', () => {
        const a = actionFor('SetApprovedDAModes')
        expect(a.parse({ domainId: '1', modes: '0' }, R1)).toEqual({ domainId: 1, modes: [0] })
        for (const bad of ['', '1', '0,0']) {
          expect(() => a.parse({ domainId: '1', modes: bad }, R1), bad).toThrow('Settlement accepts only DA mode 0, listed once.')
        }
      })

      it('bounds each periphery price, before the fallback delay', () => {
        const a = actionFor('SetPeripheryConfig')
        const t = (payload: string, state: string, delay = '60') => ({ znnPerByteOfPayload: payload, znnPerByteOfState: state, fallbackDelay: delay })
        for (const bad of ['0', '100000001']) {
          expect(() => a.parse(t(bad, '2'), R1)).toThrow(/The payload price must be from 1 to 100000000/)
          expect(() => a.parse(t('2', bad), R1)).toThrow(/The state price must be from 1 to 100000000/)
        }
        expect(() => a.parse(t('0', '2', '1'), R1)).toThrow(/The payload price/)
        expect(() => a.parse(t('1', '100000000'), R1)).not.toThrow()
      })
    })

    it('says what each method waits for', () => {
      expect(delayText(actionFor('SetPeripheryConfig'))).toMatch(/^SoftDelay: one epoch/)
      expect(delayText(actionFor('SetApprovedDAModes'))).toMatch(/^SoftDelay: one epoch/)
      expect(delayText(actionFor('SetDomainConfig'))).toBe('SoftDelay, one epoch; when a delay goes down, the old delay instead.')
      expect(delayText(actionFor('SetAssetConfig'))).toBe(
        'SoftDelay, one epoch, for a first limit; AdministratorDelay, two epochs (12 momentums on a devnet build), to raise one. Settlement refuses a lower limit.'
      )
      expect(delayText(actionFor('RegisterDomain'))).toMatch(/^None at first registration/)
    })

    it('parses domain delays and rejects a domain id above u32', () => {
      const a = actionFor('SetDomainConfig')
      expect(a.parse({ domainId: '3', withdrawalDelay: '100800', runtimeUpgradeDelay: '110000' }, R1)).toEqual({
        domainId: 3,
        withdrawalDelay: 100800n,
        runtimeUpgradeDelay: 110000n,
      })
      expect(() => a.parse({ domainId: '4294967296', withdrawalDelay: '1', runtimeUpgradeDelay: '1' }, R1)).toThrow('above')
    })

    it('parses an asset limit and checks the asset id length', () => {
      const a = actionFor('SetAssetConfig')
      const p = a.parse({ domainId: '3', assetId: ASSET, maxBatchWithdrawal: '1000' }, R1) as { assetId: Hash }
      expect(p.assetId.toString()).toBe(ASSET)
      expect(() => a.parse({ domainId: '3', assetId: 'ab', maxBatchWithdrawal: '1' }, R1)).toThrow('32 bytes')
      expect(() => a.parse({ domainId: '3', assetId: '11'.repeat(32), maxBatchWithdrawal: '1' }, R1)).toThrow(
        'The asset id must be 22 zero bytes then the ZTS bytes.'
      )
    })

    it('parses the DA modes as a list', () => {
      const a = actionFor('SetApprovedDAModes')
      expect(a.parse({ domainId: '1', modes: '0' }, R1)).toEqual({ domainId: 1, modes: [0] })
      expect(() => a.parse({ domainId: '1', modes: '300' }, R1)).toThrow('above 255')
    })

    const domainTexts = (over: Record<string, string> = {}) => {
      const a = actionFor('RegisterDomain')
      const texts = Object.fromEntries(a.fields.map((f) => [f.key, f.default ?? '']))
      return Object.assign(texts, { domainId: '3', genesisStateRoot: 'ab'.repeat(32), withdrawalDelay: '100800', runtimeUpgradeDelay: '110000' }, over)
    }

    it('parses a full domain registration with its defaults', () => {
      const a = actionFor('RegisterDomain')
      expect(a.fields.find((f) => f.key === 'runtimeConfig')?.default).toBe(DEFAULT_HEX)
      const p = a.parse(domainTexts(), R1) as unknown as { domainId: number; status: number; profileConfig: Uint8Array; genesisStateRoot: Hash; runtimeConfig: Uint8Array }
      expect(p.domainId).toBe(3)
      expect(a.fields.some((f) => f.key === 'minExecutors')).toBe(false)
      expect('minExecutors' in p).toBe(false)
      expect(p.status).toBe(settlement.DomainStatus.ACTIVE)
      expect(p.profileConfig).toHaveLength(0)
      expect(p.genesisStateRoot.toString()).toBe('ab'.repeat(32))
      expect(p.runtimeConfig).toHaveLength(40)
    })

    it('rejects a runtime config of the wrong length or version', () => {
      const a = actionFor('RegisterDomain')
      for (const bad of [DEFAULT_HEX.slice(0, -2), DEFAULT_HEX + '00', '0002' + DEFAULT_HEX.slice(4), '']) {
        expect(() => a.parse(domainTexts({ runtimeConfig: bad }), R1)).toThrow(/not a version-1 runtimeConfig/)
      }
    })

    it('parses a runtime config at each upper edge and refuses one step past it', () => {
      const a = actionFor('RegisterDomain')
      const edges: [Partial<settlement.RuntimeConfig>, Partial<settlement.RuntimeConfig>][] = [
        [{ maxCallPayload: settlement.MaxOnChainCommitmentSize }, { maxCallPayload: settlement.MaxOnChainCommitmentSize + 1 }],
        [{ maxInputGas: (1n << 63n) - 2n }, { maxInputGas: (1n << 63n) - 1n }],
        [{ maxEventDataSize: 1048576 }, { maxEventDataSize: 1048577 }],
        [{ maxOutboxPerExecution: 255 }, { maxOutboxPerExecution: 256 }],
        [{ maxChunkedPayload: 1048576 }, { maxChunkedPayload: 1048577 }],
        [{ storageFees: 1 }, { storageFees: 2 }],
      ]
      for (const [pass, fail] of edges) {
        expect(() => a.parse(domainTexts({ runtimeConfig: configHex(pass) }), R1)).not.toThrow()
        expect(() => a.parse(domainTexts({ runtimeConfig: configHex(fail) }), R1)).toThrow(/^The runtime config's /)
      }
    })

    it('names the field, value and bound for a runtime config the rules refuse', () => {
      const a = actionFor('RegisterDomain')
      expect(() => a.parse(domainTexts({ runtimeConfig: configHex({ maxReturnData: 40000 }) }), R1)).toThrow(
        "The runtime config's maxReturnData 40000 is above maxExecutionResult 32768."
      )
    })
  })

  describe('runtimeConfigProblem', () => {
    const problem = (over: Partial<settlement.RuntimeConfig>) => runtimeConfigProblem({ ...defaultConfig(), ...over })
    const MAX_CALL = settlement.MaxOnChainCommitmentSize
    const GAS_LIMIT = (1n << 63n) - 1n

    it('accepts the default', () => {
      expect(problem({})).toBeNull()
    })

    it('refuses a zero field', () => {
      expect(problem({ maxTopicsPerEvent: 0 })).toBe('maxTopicsPerEvent is 0; Settlement needs it above 0.')
      expect(problem({ maxInputGas: 0n })).toBe('maxInputGas is 0; Settlement needs it above 0.')
    })

    it('bounds maxCallPayload at the on-chain commitment size', () => {
      expect(problem({ maxCallPayload: MAX_CALL })).toBeNull()
      expect(problem({ maxCallPayload: MAX_CALL + 1 })).toMatch(/maxCallPayload 15361 is above 15360/)
    })

    it('bounds maxInputGas below 2^63 - 1', () => {
      expect(problem({ maxInputGas: GAS_LIMIT - 1n })).toBeNull()
      expect(problem({ maxInputGas: GAS_LIMIT })).toMatch(/not below 9223372036854775807/)
    })

    it('bounds maxReturnData by maxExecutionResult', () => {
      expect(problem({ maxReturnData: 32768 })).toBeNull()
      expect(problem({ maxReturnData: 40000 })).toBe('maxReturnData 40000 is above maxExecutionResult 32768.')
      expect(problem({ maxReturnData: 32769 })).toBe('maxReturnData 32769 is above maxExecutionResult 32768.')
    })

    it('bounds the byte-size fields to 1 through 1 MiB', () => {
      for (const field of ['maxExecutionResult', 'maxStateValueSize', 'maxEventDataSize'] as const) {
        const small = { maxReturnData: 1 }
        expect(problem({ ...small, [field]: 1 })).toBeNull()
        expect(problem({ ...small, [field]: 1048576 })).toBeNull()
        // maxExecutionResult 0 trips the maxReturnData rule first.
        if (field !== 'maxExecutionResult') expect(problem({ ...small, [field]: 0 })).toBe(`${field} 0 is outside 1 to 1048576.`)
        expect(problem({ ...small, [field]: 1048577 })).toBe(`${field} 1048577 is outside 1 to 1048576.`)
      }
    })

    it('refuses each of the seven fields Settlement needs above zero, and names it', () => {
      const fields = ['maxCallPayload', 'maxReturnData', 'maxEventsPerExecution', 'maxTopicsPerEvent', 'maxOutboxPerExecution', 'maxChunkedPayload'] as const
      for (const field of fields) {
        expect(problem({ [field]: 1 })).toBeNull()
        expect(problem({ [field]: 0 })).toBe(`${field} is 0; Settlement needs it above 0.`)
      }
      expect(problem({ maxInputGas: 1n })).toBeNull()
      expect(problem({ maxInputGas: 0n })).toBe('maxInputGas is 0; Settlement needs it above 0.')
    })

    it('reports the first zero field in Settlement order when several are zero', () => {
      expect(problem({ maxChunkedPayload: 0, maxOutboxPerExecution: 0 })).toMatch(/^maxOutboxPerExecution is 0/)
      expect(problem({ maxTopicsPerEvent: 0, maxEventsPerExecution: 0 })).toMatch(/^maxEventsPerExecution is 0/)
      expect(problem({ maxOutboxPerExecution: 0, maxTopicsPerEvent: 0 })).toMatch(/^maxTopicsPerEvent is 0/)
      expect(problem({ maxEventsPerExecution: 0, maxReturnData: 0 })).toMatch(/^maxReturnData is 0/)
      expect(problem({ maxReturnData: 0, maxInputGas: 0n })).toMatch(/^maxInputGas is 0/)
      expect(problem({ maxInputGas: 0n, maxCallPayload: 0 })).toMatch(/^maxCallPayload is 0/)
    })

    it('caps maxOutboxPerExecution at 255 and reports it before the return-data bound', () => {
      expect(problem({ maxOutboxPerExecution: 255 })).toBeNull()
      expect(problem({ maxOutboxPerExecution: 256 })).toBe('maxOutboxPerExecution 256 is above 255.')
      expect(problem({ maxOutboxPerExecution: 256, maxReturnData: 40000 })).toMatch(/^maxOutboxPerExecution 256/)
    })

    it('bounds maxChunkedPayload to 1 through 1 MiB', () => {
      expect(problem({ maxChunkedPayload: 1048576 })).toBeNull()
      expect(problem({ maxChunkedPayload: 1048577 })).toBe('maxChunkedPayload 1048577 is outside 1 to 1048576.')
    })

    it('refuses a zero maxExecutionResult', () => {
      expect(problem({ maxExecutionResult: 0 })).toMatch(/^maxReturnData 4096 is above maxExecutionResult 0/)
    })

    it('treats a zero field as a zero refusal before any upper bound', () => {
      expect(problem({ maxChunkedPayload: 0, maxCallPayload: MAX_CALL + 1 })).toMatch(/^maxChunkedPayload is 0/)
    })

    it('checks the gas bound before the return-data bound, and that before the byte-size ranges', () => {
      expect(problem({ maxInputGas: GAS_LIMIT, maxReturnData: 40000 })).toMatch(/^maxInputGas/)
      expect(problem({ maxReturnData: 40000, maxStateValueSize: 0 })).toMatch(/^maxReturnData/)
    })

    it('checks the byte-size ranges in order and before storageFees', () => {
      expect(problem({ maxStateValueSize: 0, maxEventDataSize: 0 })).toMatch(/^maxStateValueSize 0/)
      expect(problem({ maxEventDataSize: 0, maxStateValueSize: 1048577 })).toMatch(/^maxStateValueSize/)
      expect(problem({ maxExecutionResult: 1048577, maxStateValueSize: 0 })).toMatch(/^maxExecutionResult/)
      expect(problem({ maxEventDataSize: 0, storageFees: 2 })).toMatch(/^maxEventDataSize 0/)
    })

    it('accepts a gas bound and a call payload at the same time at their edges', () => {
      expect(problem({ maxCallPayload: MAX_CALL, maxInputGas: GAS_LIMIT - 1n, maxExecutionResult: 1048576, maxReturnData: 1048576 })).toBeNull()
    })

    it('accepts storageFees 0 and 1 and refuses 2', () => {
      expect(problem({ storageFees: 0 })).toBeNull()
      expect(problem({ storageFees: 1 })).toBeNull()
      expect(problem({ storageFees: 2 })).toMatch(/storageFees 2 is neither/)
    })

    it('names the first failing rule when two fail', () => {
      expect(problem({ maxTopicsPerEvent: 0, storageFees: 2 })).toMatch(/^maxTopicsPerEvent is 0/)
      expect(problem({ maxCallPayload: MAX_CALL + 1, maxInputGas: GAS_LIMIT })).toMatch(/^maxCallPayload/)
    })
  })

  describe('hash and key', () => {
    it('matches the SDK for the pending key and hash', () => {
      const a = actionFor('SetDomainConfig')
      const params = a.parse({ domainId: '3', withdrawalDelay: '100800', runtimeUpgradeDelay: '110000' }, R1)
      const h = hashOf(a, params)
      expect(h.key).toBe('SetDomainConfig/3')
      expect(h.hash).toBe(settlement.settlementParamsHash('SetDomainConfig', params as never).toString())
    })

    it('keys an asset limit by domain and asset', () => {
      const a = actionFor('SetAssetConfig')
      const h = hashOf(a, a.parse({ domainId: '3', assetId: ASSET, maxBatchWithdrawal: '1' }, R1))
      expect(h.key).toBe(`SetAssetConfig/3/${ASSET}`)
    })

    it('changes the hash when a value changes and keeps the key', () => {
      const a = actionFor('SetPeripheryConfig')
      const one = hashOf(a, a.parse({ znnPerByteOfPayload: '1', znnPerByteOfState: '2', fallbackDelay: '60' }, R1))
      const two = hashOf(a, a.parse({ znnPerByteOfPayload: '1', znnPerByteOfState: '3', fallbackDelay: '60' }, R1))
      expect(one.key).toBe(two.key)
      expect(one.hash).not.toBe(two.hash)
    })
  })

  describe('register domain hash', () => {
    const a = actionFor('RegisterDomain')
    const texts = () => {
      const t = Object.fromEntries(a.fields.map((f) => [f.key, f.default ?? '']))
      return Object.assign(t, { domainId: '3', genesisStateRoot: 'ab'.repeat(32), withdrawalDelay: '100800', runtimeUpgradeDelay: '110000' })
    }

    it('matches the SDK and changes with the runtime config and the genesis root', () => {
      const params = a.parse(texts(), R1)
      const base = hashOf(a, params)
      expect(base.key).toBe('RegisterDomain/3')
      expect(base.hash).toBe(settlement.settlementParamsHash('RegisterDomain', params as never).toString())
      const config = hashOf(a, a.parse({ ...texts(), runtimeConfig: configHex({ maxStateValueSize: 16385 }) }, R1))
      const root = hashOf(a, a.parse({ ...texts(), genesisStateRoot: 'ac'.repeat(32) }, R1))
      for (const other of [config, root]) {
        expect(other.key).toBe('RegisterDomain/3')
        expect(other.hash).not.toBe(base.hash)
      }
    })
  })

  describe('matching a proposal to the pending challenge', () => {
    const a = actionFor('SetPeripheryConfig')
    const params = a.parse({ znnPerByteOfPayload: '100', znnPerByteOfState: '200', fallbackDelay: '60' }, R1)
    const hashed = hashOf(a, params)

    it('is none when nothing is pending under the key', () => {
      expect(evaluateProposal(hashed, [], 1000)).toEqual({ kind: 'none' })
      expect(evaluateProposal(hashed, [challenge('SetDomainConfig/3', 'cd'.repeat(32), 2000)], 1000)).toEqual({ kind: 'none' })
    })

    it('is pending, with the momentums left, before the due height', () => {
      const state = evaluateProposal(hashed, [challenge(hashed.key, hashed.hash, 1800)], 1000)
      expect(state).toEqual({ kind: 'pending', dueHeight: 1800, expiresAtHeight: 2800, remaining: 800 })
      expect(canExecute(state)).toBe(false)
    })

    it('is pending one momentum before the due height', () => {
      const state = evaluateProposal(hashed, [challenge(hashed.key, hashed.hash, 1800)], 1799)
      expect(state).toEqual({ kind: 'pending', dueHeight: 1800, expiresAtHeight: 2800, remaining: 1 })
    })

    it('is ready at the due height and after it', () => {
      for (const height of [1800, 1801, 2799]) {
        const state = evaluateProposal(hashed, [challenge(hashed.key, hashed.hash, 1800)], height)
        expect(state).toEqual({ kind: 'ready', dueHeight: 1800, expiresAtHeight: 2800 })
        expect(canExecute(state)).toBe(true)
      }
    })

    it('is lapsed from its expiry height, or once the node marks it expired', () => {
      expect(evaluateProposal(hashed, [challenge(hashed.key, hashed.hash, 1800, 2800)], 2800)).toEqual({ kind: 'lapsed', expiresAtHeight: 2800 })
      expect(evaluateProposal(hashed, [challenge(hashed.key, hashed.hash, 1800, 2800)], 2799).kind).toBe('ready')
      const expired = challenge(hashed.key, hashed.hash, 1800, 2800, true)
      expect(evaluateProposal(hashed, [expired], 2000)).toEqual({ kind: 'lapsed', expiresAtHeight: 2800 })
      expect(canExecute({ kind: 'lapsed', expiresAtHeight: 2800 })).toBe(false)
    })

    it('is different when another proposal holds the key, and never executable', () => {
      const other = 'ef'.repeat(32)
      const state = evaluateProposal(hashed, [challenge(hashed.key, other, 1800)], 5000)
      expect(state).toEqual({ kind: 'different', dueHeight: 1800, pendingHash: other })
      expect(canExecute(state)).toBe(false)
    })
  })

  describe('registerProblem', () => {
    const a = actionFor('RegisterDomain')
    const { SINGLE, ROUND_ROBIN } = settlement.ProposerPolicy
    const texts = (over: Record<string, string> = {}) => ({
      ...Object.fromEntries(a.fields.map((f) => [f.key, f.default ?? ''])),
      domainId: '3', genesisStateRoot: 'ab'.repeat(32), withdrawalDelay: '100800', runtimeUpgradeDelay: '110000', ...over,
    })
    const params = (over: Record<string, string> = {}) => a.parse(texts(over) as never, R1) as unknown as Record<string, unknown>
    const config = (maxStateValueSize: number) =>
      Buffer.from(settlement.encodeRuntimeConfig({ ...settlement.decodeRuntimeConfig(params().runtimeConfig as Uint8Array), maxStateValueSize }))
    /** What Settlement stores when it registered the default params. */
    const stored = (over: Record<string, unknown> = {}) =>
      ({ ...params(), runtimeConfig: Buffer.from(params().runtimeConfig as Uint8Array), withdrawalDelay: 100800, runtimeUpgradeDelay: 110000, ...over }) as never
    const pending = [challenge('SetDomainConfig/3', 'cd'.repeat(32), 500, 2000)]
    const check = (over: Record<string, string>, record: never | null = stored(), previous = false, challenges: SettlementTimeChallenge[] = []) =>
      registerProblem(params(over), record, previous, challenges, 1000)
    const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')

    it('takes a new domain only with the next id', () => {
      expect(check({}, null, true)).toBeNull()
      expect(check({}, null)).toBe('Domain 2 is not registered. Settlement takes new domains only in the order of their ids.')
      expect(check({ domainId: '1' }, null)).toBeNull()
    })

    it('takes another status, another runtime config, and both', () => {
      const larger = hex(config(16385))
      expect(check({ status: '1' })).toBeNull()
      expect(check({ runtimeConfig: larger })).toBeNull()
      expect(check({ status: '1', runtimeConfig: larger })).toBeNull()
    })

    it.each<[string, Record<string, string>, string]>([
      ['the proposer policy', { proposerPolicy: String(ROUND_ROBIN) }, `proposerPolicy ${ROUND_ROBIN} differs from the stored ${SINGLE}. Settlement refuses the call.`],
      ['the runtime kind', { runtimeKind: '1' }, 'runtimeKind 1 differs from the stored 0. Settlement refuses the call.'],
      ['the genesis state root', { genesisStateRoot: 'cd'.repeat(32) }, `genesisStateRoot ${'cd'.repeat(32)} differs from the stored ${'ab'.repeat(32)}. Settlement refuses the call.`],
      ['the withdrawal delay', { withdrawalDelay: '100801' }, 'withdrawalDelay 100801 differs from the domain\'s 100800. Settlement refuses the call. "Set domain delays" changes the delays.'],
      ['the upgrade delay', { runtimeUpgradeDelay: '110001' }, 'runtimeUpgradeDelay 110001 differs from the domain\'s 110000. Settlement refuses the call. "Set domain delays" changes the delays.'],
    ])('names %s, which no such call can change', (_field, over, text) => {
      expect(check({ status: '1', ...over })).toBe(text)
    })

    it('names a maxStateValueSize that goes down', () => {
      expect(check({ runtimeConfig: hex(config(16383)) })).toBe("maxStateValueSize 16383 is below the domain's 16384. Settlement refuses the call, because a stored value can be that large.")
    })

    it('says that nothing would change', () => {
      expect(check({})).toBe('Domain 3 already has this runtime config and status, so Settlement refuses the send.')
    })

    it('refuses only a runtime change while the delays are about to change', () => {
      expect(check({ runtimeConfig: hex(config(16385)) }, stored(), false, pending)).toMatch(/^A SetDomainConfig change is pending/)
      expect(check({ status: '1' }, stored(), false, pending)).toBeNull()
    })
  })

  describe('executeProblem', () => {
    const record = { proposerPolicy: 0, finalityModel: 1, status: 0, withdrawalDelay: 100800, runtimeUpgradeDelay: 201600 }
    const params = { domainId: 3, proposerPolicy: 0, finalityModel: 1, status: 0, withdrawalDelay: 100800n, runtimeUpgradeDelay: 201600n }
    const check = (over: Record<string, unknown> = {}, rec: typeof record | null = record, challenges: SettlementTimeChallenge[] = []) =>
      executeProblem('RegisterDomain', { ...params, ...over }, rec, challenges, 1000)
    const pending = (key: string, expires = 2000, isExpired = false) => challenge(key, 'cd'.repeat(32), 500, expires, isExpired)

    it('is null when the record matches and nothing else is pending', () => {
      expect(check()).toBeNull()
    })

    it('is null for any other method', () => {
      expect(executeProblem('SetDomainConfig', params, null, [], 1000)).toBeNull()
    })

    it('says the record was not read when there is none', () => {
      expect(check({}, null)).toBe("The console has not read domain 3's record, so it cannot check what Settlement compares.")
    })

    it('names a proposer policy or finality model that differs, policy first', () => {
      expect(check({ proposerPolicy: 1 })).toBe('proposerPolicy 1 differs from the stored 0. Settlement refuses the call.')
      expect(check({ finalityModel: 0 })).toBe('finalityModel 0 differs from the stored 1. Settlement refuses the call.')
      expect(check({ proposerPolicy: 1, finalityModel: 0, status: 1 })).toMatch(/^proposerPolicy/)
    })

    it('names a delay that differs from the record', () => {
      expect(check({ withdrawalDelay: 5n })).toMatch(/^withdrawalDelay 5 differs from the domain's 100800\. .*delays changed/)
      expect(check({ runtimeUpgradeDelay: 5n })).toMatch(/^runtimeUpgradeDelay 5 differs from the domain's 201600/)
    })

    it('refuses while a SetDomainConfig change is pending for the domain', () => {
      const text = 'A SetDomainConfig change is pending for this domain, so Settlement refuses a runtime change until it completes or lapses.'
      expect(check({}, record, [pending('SetDomainConfig/3')])).toBe(text)
      expect(check({}, record, [pending('SetDomainConfig/3', 1000)])).toBeNull()
      expect(check({}, record, [pending('SetDomainConfig/3', 2000, true)])).toBeNull()
      expect(check({}, record, [pending('SetDomainConfig/4')])).toBeNull()
    })

    it('says a status change applies at once and asks for it on its own', () => {
      expect(check({ status: 1 })).toBe(
        "Status 1 differs from the domain's status 0. Settlement applies a status change at once, outside the challenge. Enter 0 to execute only the pending change, and send the status change on its own."
      )
    })

    it('reports a pending SetDomainConfig before a status change', () => {
      expect(check({ status: 1 }, record, [pending('SetDomainConfig/3')])).toMatch(/^A SetDomainConfig change/)
    })
  })
})
