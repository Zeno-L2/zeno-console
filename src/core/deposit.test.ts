import { afterEach, describe, expect, it, vi } from 'vitest'
import { PILLAR_ADDRESS, QSR_ZTS, settlement } from 'znn-typescript-sdk'
import { AccountService } from './account-service'
import { parseAmount, readDeposit } from './deposit'
import { SettlementService } from './settlement-service'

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
  const QSR = QSR_ZTS.toString()
  const OTHER = 'zts1dmmgjc6k3gqsj3rdz8sjfy'
  const USER = 'z1qq9n7fpaqd8lpcljandzmx4xtku9w4ftwyg0mq'
  afterEach(() => vi.restoreAllMocks())

  /** The node's tokens have 2 decimals and `owner`, and Settlement holds a record of each unless `record` is null. */
  function node({ decimals = 2, owner = USER, record = {} }: { decimals?: number | null; owner?: string | null; record?: object | null } = {}) {
    const reads = { decimals: vi.fn(async () => decimals), owner: vi.fn(async () => owner), record: vi.fn(async () => record) }
    vi.spyOn(AccountService, 'getInstance').mockReturnValue({ getTokenDecimals: reads.decimals, getTokenOwner: reads.owner } as never)
    vi.spyOn(SettlementService, 'getInstance').mockReturnValue({ getAssetInfo: reads.record } as never)
    return reads
  }

  it('reads the token and the amount in its base units', async () => {
    const reads = node()
    const deposit = await readDeposit(2, ` ${ZNN} `, '1.25')
    expect(deposit.token.toString()).toBe(ZNN)
    expect(deposit.amount).toBe(125n)
    expect(reads.decimals).toHaveBeenCalledWith(ZNN)
    expect(reads.record).toHaveBeenCalledWith(2, settlement.assetIdFromZts(deposit.token))
  })

  it('says what is wrong with the token', async () => {
    await expect(readDeposit(1, 'ZNN', '1')).rejects.toThrow('Enter a valid token standard that starts with zts1.')
    node({ decimals: null })
    await expect(readDeposit(1, ZNN, '1')).rejects.toThrow('The token does not exist.')
  })

  it.each([
    ['ZNN', ZNN, USER, 'ZNN'],
    ['QSR', QSR, USER, 'QSR'],
    ['a token of an embedded contract', OTHER, PILLAR_ADDRESS.toString(), OTHER],
  ])('says that Settlement does not take %s before it has a limit in the domain', async (_name, token, owner, named) => {
    node({ owner, record: null })
    await expect(readDeposit(2, token, '1')).rejects.toThrow(
      `Settlement does not take ${named} in domain 2 yet: the administrator has to set a limit for it first.`
    )
    node({ owner })
    expect((await readDeposit(2, token, '1')).amount).toBe(100n)
  })

  it.each([
    ['a user issued', USER],
    ['nobody owns', null],
  ])('takes a token that %s, with no record of it in the domain yet', async (_name, owner) => {
    node({ owner, record: null })
    expect((await readDeposit(2, OTHER, '1')).amount).toBe(100n)
  })
})
