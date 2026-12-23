import { describe, expect, it } from 'vitest'
import { SettlementDomainInfo, SettlementPeripheryConfig, settlement } from 'znn-typescript-sdk'
import { NETWORK_RULES } from '@/config'
import { fixture } from '../../test/rpc-fixture'
import { TIMED_ACTIONS, actionFor, effectOf, registerProblem } from './admin-actions'
import { startsFromStored, storedTexts, typedDomainId } from './admin-stored'

/** A domain as the node returns it, with no value that equals the form's default where Settlement leaves a choice. */
const domain = SettlementDomainInfo.fromJson({
  ...fixture.domainInfo,
  domainId: 1,
  runtimeKind: settlement.RuntimeKind.EVM,
  execProfile: settlement.ExecProfile.ATTESTATION,
  profileConfig: '',
  proposerPolicy: settlement.ProposerPolicy.ROUND_ROBIN,
  finalityModel: settlement.FinalityModel.DELAY,
  status: settlement.DomainStatus.PAUSED,
  withdrawalDelay: 8640,
  runtimeUpgradeDelay: 17280,
  runtimeConfig: Buffer.from(
    settlement.encodeRuntimeConfig({
      maxCallPayload: 8192, maxInputGas: 200_000_000n, maxReturnData: 2048, maxExecutionResult: 32768,
      maxStateValueSize: 16384, maxEventsPerExecution: 64, maxEventDataSize: 1024, maxTopicsPerEvent: 4,
      maxOutboxPerExecution: 32, maxChunkedPayload: 262144, storageFees: 0,
    })
  ).toString('base64'),
})

describe('the stored values as form texts', () => {
  it('repeats a registered domain so exactly that Settlement would see no change', () => {
    const register = actionFor('RegisterDomain')
    const params = register.parse({ domainId: '1', ...storedTexts(register, domain) }, NETWORK_RULES[1])
    expect(effectOf('RegisterDomain', params, domain)).toEqual({ registers: false, status: null, challenge: false })
    expect(registerProblem(params, domain, true, [], 1000)).toContain('already has this runtime config and status')
  })

  it('leaves the status as the only change when only the status is typed', () => {
    const register = actionFor('RegisterDomain')
    const params = register.parse({ domainId: '1', ...storedTexts(register, domain), status: '0' }, NETWORK_RULES[1])
    expect(effectOf('RegisterDomain', params, domain)).toEqual({ registers: false, status: 0, challenge: false })
    expect(registerProblem(params, domain, true, [], 1000)).toBeNull()
  })

  it("gives the domain's delays and the network's prices", () => {
    expect(storedTexts(actionFor('SetDomainConfig'), domain)).toEqual({ withdrawalDelay: '8640', runtimeUpgradeDelay: '17280' })
    // Above 2^53, where a number would lose its last digits.
    const prices = new SettlementPeripheryConfig(9007199254740993n, 200n, 60)
    expect(storedTexts(actionFor('SetPeripheryConfig'), prices)).toEqual({
      znnPerByteOfPayload: '9007199254740993', znnPerByteOfState: '200', fallbackDelay: '60',
    })
  })

  it('is offered for the changes that send several values at once', () => {
    expect(TIMED_ACTIONS.filter(startsFromStored).map((a) => a.method)).toEqual(['SetPeripheryConfig', 'SetDomainConfig', 'RegisterDomain'])
  })

  it.each([
    ['1', 1],
    [' 7 ', 7],
    ['4294967295', 4294967295],
    ['4294967296', null],
    ['0', null],
    ['', null],
    ['1.5', null],
    ['0x1', null],
    ['one', null],
    [undefined, null],
  ])('reads the typed domain id %j as %j', (text, id) => expect(typedDomainId(text)).toBe(id))
})
