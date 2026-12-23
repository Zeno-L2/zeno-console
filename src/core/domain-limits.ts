import { settlement } from 'znn-typescript-sdk'
import type { SettlementDomainInfo } from 'znn-typescript-sdk'

/** What Settlement holds a call and a deposit of a domain against. */
export interface DomainLimits {
  maxCallPayload: number
  maxInputGas: bigint
}

/**
 * The domain's own limits. Settlement enforces these, and the SDK's
 * constants are only the values a WASM domain starts with. They stand in
 * for a domain the console has not read, or whose config it cannot decode.
 */
export function limitsOf(domains: SettlementDomainInfo[], domainId: number): DomainLimits {
  const domain = domains.find((d) => d.domainId === domainId)
  try {
    if (domain) {
      const { maxCallPayload, maxInputGas } = settlement.decodeRuntimeConfig(domain.runtimeConfig)
      return { maxCallPayload, maxInputGas }
    }
  } catch {
    // The defaults below.
  }
  return { maxCallPayload: settlement.MaxCallPayload, maxInputGas: settlement.MaxInputGas }
}
