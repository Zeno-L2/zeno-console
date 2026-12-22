import { extractNumberDecimals } from 'znn-typescript-sdk'
import type { TokenStandard } from 'znn-typescript-sdk'
import { AccountService } from './account-service'
import { parseToken } from './arg-parser'

/**
 * Turns an amount typed in a token's own units into base units. The
 * SDK's conversion drops the digits a token cannot hold and also reads
 * an exponent, so the text is checked first. Throws an `Error` that says
 * what to enter.
 */
export function parseAmount(text: string, decimals: number): bigint {
  const amount = text.trim()
  if (amount === '') throw new Error('Enter an amount.')
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(amount)) throw new Error('Enter the amount as a number, such as 1.5.')
  const fraction = (amount.split('.')[1] ?? '').replace(/0+$/, '')
  if (fraction.length > decimals) {
    throw new Error(decimals === 0 ? 'The token has no decimals: enter a whole number.' : `The token has ${decimals} decimals: enter no more than that.`)
  }
  const base = extractNumberDecimals(amount, decimals)
  if (base <= 0n) throw new Error('Enter an amount above zero.')
  return base
}

/** A typed deposit as the token and the amount in base units. Throws an `Error` that says what to enter. */
export async function readDeposit(token: string, amount: string): Promise<{ token: TokenStandard; amount: bigint }> {
  const standard = parseToken(token.trim())
  const decimals = await AccountService.getInstance().getTokenDecimals(standard.toString())
  if (decimals === null) throw new Error('The token does not exist.')
  return { token: standard, amount: parseAmount(amount, decimals) }
}
