import { GatewayVerificationError, StaleAnswerError } from 'zeno-client'
import type { DomainStatus, RootChecked, VerificationReport } from 'zeno-client'

export type VerificationState = 'verified' | 'pending' | 'gateway' | 'inconsistent'

/** What the console or the client checked on one value. */
export interface Check {
  /** The value's root equals Settlement's root for its batch. */
  rootChecked: boolean
  /** Proofs verified, for a value read through state proofs. */
  proofs?: number
  /** Each proof is for the path the runtime derives. */
  pathsChecked?: boolean
}

export interface VerificationInput {
  /** The completed check; null when the value carries no proof. */
  check: Check | null
  /** The domain's status from `zeno_getHead`. */
  domainStatus?: DomainStatus | null
  /** A check failed. */
  failed?: boolean
}

/**
 * The badge state of one L2 value, read from the check and never from a
 * flag the gateway sends:
 *
 * - `inconsistent`: the domain is INCONSISTENT or a check failed.
 * - `gateway`: no proof came with the value, or a proof is for the
 *   wrong paths. The console has not checked it.
 * - `verified`: the value's root equals Settlement's root for its
 *   batch.
 * - `pending`: Settlement on the node does not hold the batch yet.
 */
export function verificationState(input: VerificationInput): VerificationState {
  if (input.failed || input.domainStatus === 'INCONSISTENT') return 'inconsistent'
  const { check } = input
  if (check === null) return 'gateway'
  if (check.proofs !== undefined && (check.proofs === 0 || check.pathsChecked !== true)) return 'gateway'
  return check.rootChecked === true ? 'verified' : 'pending'
}

/** A note for the badge when a proof did not count, or null. */
export function verificationNote(input: VerificationInput): string | null {
  const check = input.check
  if (check?.proofs === undefined) return null
  if (check.proofs === 0) return 'The gateway sent no proof for this value, so the console could not check it.'
  if (check.pathsChecked !== true) return 'The proofs are not for the paths this value is read from.'
  return null
}

/** An answer's fields with the client's check of them. */
export type Checked<T> = T & { check: VerificationReport }

/**
 * A root-checked answer's fields at top level beside its `check`,
 * wherever the client put them. The check says whether Settlement's
 * root was compared.
 */
export function answerOf<T extends object>(answer: RootChecked<T>): Checked<T> {
  if ('unverified' in answer) return { ...answer.unverified, check: answer.check } as Checked<T>
  return answer
}

/**
 * True for a check that failed. A stale answer is not one: the client's
 * height and the gateway's differ, and a later read can pass.
 */
export function isFailedCheck(error: unknown): error is GatewayVerificationError {
  return error instanceof GatewayVerificationError && !(error instanceof StaleAnswerError)
}

/** Shown beside a value not checked yet: the answer was stale. */
export const STALE_NOTE =
  'The gateway answered from another L1 height than your node, so the console has not checked this answer yet. Read again in a few seconds.'
