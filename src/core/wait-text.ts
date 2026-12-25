import { BLOCK_TIME_SECONDS } from '../config'

/**
 * A wait in momentums and the time it takes at one momentum every
 * BLOCK_TIME_SECONDS: minutes up to two hours, hours up to three days,
 * then half days. Testnet's delays are a day and more.
 */
export function waitText(momentums: number): string {
  const minutes = Math.ceil((momentums * BLOCK_TIME_SECONDS) / 60)
  const hours = Math.round(minutes / 60)
  const time =
    minutes < 120 ? `${minutes} min` : hours < 72 ? `${hours} hours` : `${Math.round(hours / 12) / 2} days`
  return `${momentums} momentums, about ${time}`
}
