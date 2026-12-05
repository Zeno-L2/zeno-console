import type { DomainStatus, VerificationReport } from 'zeno-client'

export type VerificationState = 'verified' | 'partial' | 'pending' | 'inconsistent'

export interface VerificationInput {
  /**
   * True when the value passed its checks: the gateway's `verified` flag,
   * or the console's own check for a receipt.
   */
  verified: boolean
  /** The client's own checks, when the read ran them. */
  check?: VerificationReport | Pick<VerificationReport, 'rootChecked'> | null
  /** The domain's status from `zeno_getHead`. */
  domainStatus?: DomainStatus | null
  /** True when an SDK check threw. */
  failed?: boolean
}

/**
 * The badge state of one L2 value (`ZENO-CONSOLE.md` 3):
 *
 * - `inconsistent`: the domain is INCONSISTENT or a check failed.
 * - `pending`: the gateway built it and L1 has not accepted it.
 * - `partial`: a Settlement or proof-path check is incomplete.
 * - `verified`: `latest` or `finalized`, with proofs checked.
 */
export function verificationState(input: VerificationInput): VerificationState {
  if (input.failed || input.domainStatus === 'INCONSISTENT') return 'inconsistent'
  if (!input.verified) return 'pending'
  return verificationNote(input) ? 'partial' : 'verified'
}

/** A note for the badge when a check did not run, or null when there is nothing to add. */
export function verificationNote(input: VerificationInput): string | null {
  const check = input.check
  if (!input.verified) return null
  if (!check || !check.rootChecked) {
    return 'The reported batch was not fully verified against Settlement.'
  }
  if ('pathsChecked' in check && !check.pathsChecked) {
    if (check.proofs === 0) return 'The view did not return proofs for the requested paths.'
    return 'The values are in the committed state, but they are not confirmed to belong to the requested contract.'
  }
  return null
}
