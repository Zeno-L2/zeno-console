import { describe, expect, it } from 'vitest'
import { releaseWaitMs } from './release-wait'

describe('releaseWaitMs', () => {
  it('waits the delay plus 10 momentums, doubled, 800 s for the devnet delay of 30', () => {
    expect(releaseWaitMs(30)).toBe(800_000)
  })

  it('throws, naming the delay, for a wait above 30 minutes, and allows one below', () => {
    expect(() => releaseWaitMs(81)).toThrow(
      "Domain 1's withdrawalDelay is 81 momentums, so the release wait would pass 30 minutes; run the suite on a devnet domain with a shorter delay."
    )
    expect(releaseWaitMs(79)).toBe(1_780_000)
  })
})
