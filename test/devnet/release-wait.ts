import { BLOCK_TIME_SECONDS } from '@/config'

const THIRTY_MINUTES = 30 * 60 * 1000

/**
 * How long to wait for a withdrawal delay of `withdrawalDelay`
 * momentums: the delay plus 10 momentums, doubled, at
 * BLOCK_TIME_SECONDS. Throws above 30 minutes, naming the delay.
 */
export function releaseWaitMs(withdrawalDelay: number): number {
  const wait = (withdrawalDelay + 10) * BLOCK_TIME_SECONDS * 1000 * 2
  if (wait > THIRTY_MINUTES) {
    throw new Error(
      `Domain 1's withdrawalDelay is ${withdrawalDelay} momentums, so the release wait would pass 30 minutes; run the suite on a devnet domain with a shorter delay.`
    )
  }
  return wait
}
