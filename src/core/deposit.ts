import { Address, QSR_ZTS, ZNN_ZTS, extractNumberDecimals, settlement } from 'znn-typescript-sdk'
import type { TokenStandard } from 'znn-typescript-sdk'
import { AccountService } from './account-service'
import { parseToken } from './arg-parser'
import { SettlementService } from './settlement-service'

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

/**
 * Throws when Settlement would refuse the token in the domain. It takes
 * ZNN, QSR and a token an embedded contract owns, such as a bridged one,
 * only once the administrator has set a limit for it there. Any other
 * token needs none.
 */
async function requireTaken(domainId: number, token: TokenStandard): Promise<void> {
  if ((await SettlementService.getInstance().getAssetInfo(domainId, settlement.assetIdFromZts(token))) !== null) return
  const zts = token.toString()
  const symbol = zts === ZNN_ZTS.toString() ? 'ZNN' : zts === QSR_ZTS.toString() ? 'QSR' : null
  if (symbol === null) {
    const owner = await AccountService.getInstance().getTokenOwner(zts)
    if (owner === null || Address.parse(owner).getBytes()[0] !== 1) return
  }
  throw new Error(`Settlement does not take ${symbol ?? zts} in domain ${domainId} yet: the administrator has to set a limit for it first.`)
}

/**
 * A typed deposit into the domain, as the token and the amount in base
 * units. Throws an `Error` that says what to enter, or why Settlement
 * would refuse the token.
 */
export async function readDeposit(domainId: number, token: string, amount: string): Promise<{ token: TokenStandard; amount: bigint }> {
  const standard = parseToken(token.trim())
  const decimals = await AccountService.getInstance().getTokenDecimals(standard.toString())
  if (decimals === null) throw new Error('The token does not exist.')
  const deposit = { token: standard, amount: parseAmount(amount, decimals) }
  await requireTaken(domainId, standard)
  return deposit
}
