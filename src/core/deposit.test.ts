import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountService } from './account-service'
import { parseAmount, readDeposit } from './deposit'

describe('parseAmount', () => {
  it.each([
    ['2.5', 8, 250_000_000n],
    [' 1 ', 8, 100_000_000n],
    ['.5', 8, 50_000_000n],
    ['3.', 8, 300_000_000n],
    ['0.00000001', 8, 1n],
    ['1.123456780000', 8, 112_345_678n],
    ['7', 0, 7n],
    ['7.0', 0, 7n],
  ])('reads %j with %i decimals', (text, decimals, base) => {
    expect(parseAmount(text, decimals)).toBe(base)
  })

  it.each([
    ['', 8, 'Enter an amount.'],
    ['  ', 8, 'Enter an amount.'],
    ['0', 8, 'Enter an amount above zero.'],
    ['1,5', 8, 'Enter the amount as a number, such as 1.5.'],
    ['1.2.3', 8, 'Enter the amount as a number, such as 1.5.'],
    ['-1', 8, 'Enter the amount as a number, such as 1.5.'],
    ['1e3', 8, 'Enter the amount as a number, such as 1.5.'],
    ['.', 8, 'Enter the amount as a number, such as 1.5.'],
    ['1.123456789', 8, 'The token has 8 decimals: enter no more than that.'],
    ['1.5', 0, 'The token has no decimals: enter a whole number.'],
  ])('refuses %j with %i decimals', (text, decimals, message) => {
    expect(() => parseAmount(text, decimals)).toThrow(message)
  })
})

describe('readDeposit', () => {
  const ZNN = 'zts1znnxxxxxxxxxxxxx9z4ulx'
  afterEach(() => vi.restoreAllMocks())

  it('reads the token and the amount in its base units', async () => {
    const decimals = vi.fn(async () => 2)
    vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getTokenDecimals: decimals } as never)
    const deposit = await readDeposit(` ${ZNN} `, '1.25')
    expect(deposit.token.toString()).toBe(ZNN)
    expect(deposit.amount).toBe(125n)
    expect(decimals).toHaveBeenCalledWith(ZNN)
  })

  it('says what is wrong with the token', async () => {
    await expect(readDeposit('ZNN', '1')).rejects.toThrow('Enter a valid token standard that starts with zts1.')
    vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getTokenDecimals: async () => null } as never)
    await expect(readDeposit(ZNN, '1')).rejects.toThrow('The token does not exist.')
  })
})
