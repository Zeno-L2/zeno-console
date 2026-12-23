import { describe, expect, it } from 'vitest'
import { settlement } from 'znn-typescript-sdk'
import { DOMAIN_RUNTIME_CONFIG, runtimeConfig } from './composables/call-test-helpers'
import { limitsOf } from './domain-limits'

const domains = [
  { domainId: 1, runtimeConfig: DOMAIN_RUNTIME_CONFIG },
  { domainId: 2, runtimeConfig: runtimeConfig({ maxCallPayload: 4096, maxInputGas: 5_000_000n }) },
  { domainId: 3, runtimeConfig: Buffer.from('ffff', 'hex') },
] as never

describe('limitsOf', () => {
  const defaults = { maxCallPayload: settlement.MaxCallPayload, maxInputGas: settlement.MaxInputGas }

  it.each([
    ['of the domain asked for', 2, { maxCallPayload: 4096, maxInputGas: 5_000_000n }],
    ['by default for a domain the console has not read', 4, defaults],
    ['by default for a config it cannot decode', 3, defaults],
  ])('gives the limits %s', (_name, domainId, limits) => {
    expect(limitsOf(domains, domainId)).toEqual(limits)
  })
})
