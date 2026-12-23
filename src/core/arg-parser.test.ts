import { describe, expect, it } from 'vitest'
import { UnsupportedTypeError } from 'zeno-client'
import { parseArgs, parseOwner, parseTextValue, resolveAssetIdText } from './arg-parser'

describe('parseTextValue', () => {
  it('parses integers as bigints from decimal or hex', () => {
    expect(parseTextValue('u64', ' 42 ')).toBe(42n)
    expect(parseTextValue('u256', '0xff')).toBe(255n)
    expect(parseTextValue('i32', '-7')).toBe(-7n)
    expect(parseTextValue('i8', '-1')).toBe(-1n)
    expect(parseTextValue('u128', '1')).toBe(1n)
  })

  it('rejects a non-number, a negative unsigned number and unsupported types', () => {
    expect(() => parseTextValue('u64', '1.5')).toThrow('Enter a whole number.')
    expect(() => parseTextValue('u8', '-1')).toThrow('is not negative')
    expect(() => parseTextValue('i256', '1')).toThrow()
  })

  it.each([
    ['u8', '255', '256', '0 to 255'],
    ['u64', '18446744073709551615', '18446744073709551616', '0 to 18446744073709551615'],
    ['u128', (2n ** 128n - 1n).toString(), (2n ** 128n).toString(), '0 to 2^128 - 1'],
    ['i8', '127', '128', '-128 to 127'],
    ['i16', '-32768', '-32769', '-32768 to 32767'],
    ['i128', (-(2n ** 127n)).toString(), (-(2n ** 127n) - 1n).toString(), '-2^127 to 2^127 - 1'],
  ])('takes %s up to its bound and names the range past it', (type, last, past, range) => {
    expect(parseTextValue(type, last)).toBe(BigInt(last))
    expect(() => parseTextValue(type, past)).toThrow(`${type} out of range: enter ${range}.`)
  })

  it('takes hex for a number without a sign only', () => {
    expect(() => parseTextValue('i16', '-0x5')).toThrow('Enter a whole number.')
  })

  it('parses booleans only as true or false', () => {
    expect(parseTextValue('bool', 'true')).toBe(true)
    expect(parseTextValue('bool', 'false')).toBe(false)
    expect(() => parseTextValue('bool', 'yes')).toThrow('Enter true or false.')
  })

  it('checks hex bytes, hashes and fixed bytes by length', () => {
    expect(parseTextValue('bytes', '0xdeadbeef')).toBe('0xdeadbeef')
    expect(parseTextValue('bytes', '')).toBe('')
    expect(() => parseTextValue('bytes', 'xyz')).toThrow('hex')
    expect(() => parseTextValue('hash', 'ab')).toThrow('32 bytes')
    expect(parseTextValue('hash', 'ab'.repeat(32))).toBe('ab'.repeat(32))
    expect(() => parseTextValue('bytes4', 'aabb')).toThrow('4 bytes')
    expect(parseTextValue('bytes4', 'aabbccdd')).toBe('aabbccdd')
  })

  describe('32-byte fields', () => {
    const CALLER = 'b0ebd11e758ddc06bc598e4d693943a807f9e9838b2840946e2c4c2f6ace00fa'
    const ADDRESS = 'z1qpeet8dcjg0m6x6m3tg437wnc42aa2nez2fzth'
    const ZNN_ASSET = '0000000000000000000000000000000000000000000014e66318c6318c6318c6'
    const QSR_ASSET = '0000000000000000000000000000000000000000000004066318c6318c6318c6'

    it('turns a z1 address into its caller key', () => {
      expect(parseTextValue('hash', ` ${ADDRESS} `)).toBe(CALLER)
      expect(parseTextValue('bytes32', ADDRESS)).toBe(CALLER)
      expect(parseTextValue('hash', 'z1qq6eg8n43g032hanpsfp02qcdmv7zfj3y2lt5d')).toBe(
        '8596e4919e0195ff2247a7e66a2c1e9176d1237b6864b147c8a73e28ee9bc730'
      )
    })

    it('accepts a canonical asset id, and refuses a malformed or non-canonical one', () => {
      expect(parseTextValue('assetId', ZNN_ASSET)).toBe(ZNN_ASSET)
      expect(parseTextValue('assetId', `0x${QSR_ASSET}`)).toBe(`0x${QSR_ASSET}`)
      expect(() => parseTextValue('assetId', 'ab')).toThrow(/32 bytes/)
      expect(() => parseTextValue('assetId', 'zz'.repeat(32))).toThrow(/hex/)
      expect(() => parseTextValue('assetId', '11'.repeat(32))).toThrow(/canonical asset id/)
    })

    it('turns a zts1 token standard into its asset id', () => {
      expect(parseTextValue('bytes32', 'zts1znnxxxxxxxxxxxxx9z4ulx')).toBe(ZNN_ASSET)
      expect(parseTextValue('hash', 'zts1qsrxxxxxxxxxxxxxmrhjll')).toBe(QSR_ASSET)
    })

    it('turns a zts1 token standard into the asset id of an assetId field', () => {
      expect(parseTextValue('assetId', 'zts1znnxxxxxxxxxxxxx9z4ulx')).toBe(ZNN_ASSET)
      expect(parseTextValue('assetId', ' zts1qsrxxxxxxxxxxxxxmrhjll ')).toBe(QSR_ASSET)
      expect(() => parseTextValue('assetId', 'zts1abc')).toThrow('valid token standard')
    })

    it('refuses a z1 address in an assetId field', () => {
      const message = 'Enter a token standard that starts with zts1, or an asset id as hex.'
      expect(() => parseTextValue('assetId', ADDRESS)).toThrow(message)
      expect(() => parseTextValue('assetId', 'z1abc')).toThrow(message)
    })

    it('resolves an assetId text to its full token standard and asset id', () => {
      const znn = { kind: 'asset', source: 'zts1znnxxxxxxxxxxxxx9z4ulx', hex: ZNN_ASSET }
      expect(resolveAssetIdText('zts1znnxxxxxxxxxxxxx9z4ulx')).toEqual(znn)
      expect(resolveAssetIdText(`0x${ZNN_ASSET.toUpperCase()}`)).toEqual(znn)
      expect(resolveAssetIdText('11'.repeat(32))).toBeNull()
      expect(resolveAssetIdText(ADDRESS)).toBeNull()
      expect(resolveAssetIdText('ab')).toBeNull()
    })

    it('keeps hex working with or without 0x', () => {
      expect(parseTextValue('hash', CALLER)).toBe(CALLER)
      expect(parseTextValue('bytes32', `0x${CALLER}`)).toBe(`0x${CALLER}`)
      expect(() => parseTextValue('bytes32', 'abcd')).toThrow('32 bytes')
      expect(() => parseTextValue('bytes32', 'zz')).toThrow('Enter bytes as hex.')
    })

    it('names what is wrong with a bad address or token standard', () => {
      expect(() => parseTextValue('hash', 'z1qpeet8dcjg0m6x6m3tg437wnc42aa2nez2fzzz')).toThrow('valid Zenon address')
      expect(() => parseTextValue('hash', 'z1abc')).toThrow('valid Zenon address')
      expect(() => parseTextValue('bytes32', 'zts1abc')).toThrow('valid token standard')
    })

    it('converts only 32-byte types', () => {
      expect(() => parseTextValue('bytes16', ADDRESS)).toThrow('Enter bytes as hex.')
      expect(() => parseTextValue('bytes', ADDRESS)).toThrow('hex')
    })
  })

  it('keeps a string as typed and checks an address with its checksum', () => {
    expect(parseTextValue('string', ' hi ')).toBe(' hi ')
    expect(parseTextValue('l1Address', 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp')).toBe(
      'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp'
    )
    for (const wrong of ['nope', '', 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrq', 'zts1znnxxxxxxxxxxxxx9z4ulx']) {
      expect(() => parseTextValue('l1Address', wrong)).toThrow('Enter a valid Zenon address that starts with z1.')
    }
  })

  it('refuses list and tuple types, as the client does', () => {
    expect(() => parseTextValue('list<u32>', '[1, 2]')).toThrow(UnsupportedTypeError)
    expect(() => parseTextValue('(u8,bytes4)', '[9, "aabbccdd"]')).toThrow(UnsupportedTypeError)
  })
})

describe('parseArgs', () => {
  const params = [
    { name: 'start', type: 'u64' },
    { name: 'flag', type: 'bool' },
  ]

  it('returns the values in order when every field parses', () => {
    expect(parseArgs(params, ['5', 'true'])).toEqual({ values: [5n, true], errors: [null, null] })
  })

  it('reports each bad field and returns no values', () => {
    const parsed = parseArgs(params, ['x', 'true'])
    expect(parsed.values).toBeNull()
    expect(parsed.errors[0]).toBe('Enter a whole number.')
    expect(parsed.errors[1]).toBeNull()
  })

  it('counts a missing text as empty', () => {
    expect(parseArgs(params, []).values).toBeNull()
  })
})

describe('parseOwner', () => {
  const USER = 'z1qqjnwjjpnue8xmmpanz6csze6tcmtzzdtfsww7'

  it('takes a user address, with the spaces around it that a paste can bring', () => {
    expect(parseOwner(USER).toString()).toBe(USER)
    expect(parseOwner(`  ${USER}\n`).toString()).toBe(USER)
  })

  it.each([
    ['no address', 'z1wrong', 'Enter a valid Zenon address'],
    ['an address with a wrong letter', `${USER.slice(0, -1)}q`, 'Enter a valid Zenon address'],
    ['the zero address', 'z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f', 'the contract would have no owner'],
    ['a contract on L1', 'z1qxemdeddedxsettlementxxxxxxxxxxqtmqrx9', 'cannot act as an owner'],
  ])('refuses %s', (_name, text, message) => {
    expect(() => parseOwner(text)).toThrow(message)
  })
})
