import { l1Caller, parseType } from 'zeno-client'
import type { Param, Value } from 'zeno-client'
import { Address, Hash, TokenStandard, settlement } from 'znn-typescript-sdk'

/** Where a 32-byte value came from when the text was an address or a token standard. */
export interface ResolvedKey {
  kind: 'caller' | 'asset'
  /** The address or token standard the user typed. */
  source: string
  /** The 32 bytes as 64 hex digits. */
  hex: string
}

/** True for the types that hold 32 bytes: `hash`, `bytes32` and `assetId`. */
export function isKey32(type: string): boolean {
  const spec = parseType(type)
  return spec.kind === 'hash' || spec.kind === 'assetId' || (spec.kind === 'bytesN' && spec.length === 32)
}

/** The address in `source`, or an `Error` that says what to enter. */
function parseAddress(source: string): Address {
  try {
    return Address.parse(source)
  } catch {
    throw new Error('Enter a valid Zenon address that starts with z1.')
  }
}

/**
 * The address in `text` when it can own a contract, or an `Error` that
 * says what is wrong. Only an owner can hand a contract on, so one that
 * cannot act loses it for good.
 */
export function parseOwner(text: string): Address {
  const address = parseAddress(text.trim())
  const bytes = address.getBytes()
  if (bytes.every((byte) => byte === 0)) throw new Error('Nobody holds the zero address, so the contract would have no owner.')
  // The first byte is 0 for a user and 1 for a contract on L1.
  if (bytes[0] !== 0) throw new Error('This is the address of a contract on L1, which cannot act as an owner.')
  return address
}

/** The token standard in `source`, or an `Error` that says what to enter. */
export function parseToken(source: string): TokenStandard {
  try {
    return TokenStandard.parse(source)
  } catch {
    throw new Error('Enter a valid token standard that starts with zts1.')
  }
}

/**
 * Converts a `z1` address to its caller key or a `zts1` token standard to
 * its asset id. Returns null for any other text, and throws an `Error` that
 * names what is wrong when the text starts like one but is not valid.
 */
export function resolveKeyText(text: string): ResolvedKey | null {
  const source = text.trim()
  if (source.startsWith('z1')) return { kind: 'caller', source, hex: l1Caller(parseAddress(source)).toString() }
  if (source.startsWith('zts1')) return { kind: 'asset', source, hex: settlement.assetIdFromZts(parseToken(source)).toString() }
  return null
}

/**
 * Resolves the text of an `assetId` field to the token standard and the
 * asset id it encodes, from a `zts1` token standard or from canonical
 * hex. Returns null for any other text, a `z1` address included, and
 * throws like `resolveKeyText` for a malformed token standard.
 */
export function resolveAssetIdText(text: string): ResolvedKey | null {
  const source = text.trim()
  if (source.startsWith('zts1')) return resolveKeyText(source)
  const hex = source.replace(/^0x/i, '')
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null
  try {
    const token = settlement.ztsFromAssetId(Hash.parse(hex))
    return { kind: 'asset', source: token.toString(), hex: hex.toLowerCase() }
  } catch {
    return null
  }
}

/** Throws an `Error` that names the range when `n` does not fit an integer type. */
function checkRange(type: string, signed: boolean, bits: number, n: bigint) {
  const power = BigInt(signed ? bits - 1 : bits)
  const min = signed ? -(2n ** power) : 0n
  const max = 2n ** power - 1n
  if (n >= min && n <= max) return
  // A bound of more than 64 bits is too long to read as digits.
  const range = bits > 64 ? `${signed ? `-2^${power}` : 0} to 2^${power} - 1` : `${min} to ${max}`
  throw new Error(`${type} out of range: enter ${range}.`)
}

/**
 * Turns the text a user typed into the value of `type`. Integers take
 * decimal or `0x` hex, bytes take hex (a 32-byte type also takes a `z1`
 * address or a `zts1` token standard and returns the resolved hex, and
 * an `assetId` takes a `zts1` token standard but no `z1` address), and
 * a bool takes `true` or `false`. A list or tuple type is refused, as
 * the client refuses it. Throws an `Error` that names what is wrong.
 */
export function parseTextValue(type: string, text: string): Value {
  const spec = parseType(type)
  const trimmed = text.trim()
  switch (spec.kind) {
    case 'uint':
    case 'int': {
      if (!/^(-?\d+|0x[0-9a-fA-F]+)$/.test(trimmed)) throw new Error('Enter a whole number.')
      const n = BigInt(trimmed)
      if (spec.kind === 'uint' && n < 0n) throw new Error('Enter a number that is not negative.')
      checkRange(type, spec.kind === 'int', spec.bits, n)
      return n
    }
    case 'bool':
      if (trimmed !== 'true' && trimmed !== 'false') throw new Error('Enter true or false.')
      return trimmed === 'true'
    case 'bytes':
    case 'bytesN':
    case 'hash':
    case 'assetId': {
      if (spec.kind === 'assetId' && trimmed.startsWith('z1')) {
        throw new Error('Enter a token standard that starts with zts1, or an asset id as hex.')
      }
      if (isKey32(type)) {
        const resolved = resolveKeyText(trimmed)
        if (resolved) return resolved.hex
      }
      const hex = trimmed.replace(/^0x/i, '')
      if (!/^([0-9a-fA-F]{2})*$/.test(hex)) throw new Error('Enter bytes as hex.')
      if ((spec.kind === 'hash' || spec.kind === 'assetId') && hex.length !== 64) throw new Error('Enter 32 bytes (64 hex digits).')
      if (spec.kind === 'assetId') {
        // The client's rule: go-zenon must map the id to a token
        // standard.
        try {
          settlement.ztsFromAssetId(Hash.parse(hex))
        } catch {
          throw new Error('Enter a canonical asset id.')
        }
      }
      if (spec.kind === 'bytesN' && hex.length !== spec.length * 2) {
        throw new Error(`Enter ${spec.length} bytes (${spec.length * 2} hex digits).`)
      }
      return trimmed
    }
    case 'string':
      return text
    case 'l1Address':
      parseAddress(trimmed)
      return trimmed
  }
}

export interface ParsedArgs {
  /** The values in declared order, present only when every field parsed. */
  values: Value[] | null
  /** One message per field, null where the field is fine. */
  errors: (string | null)[]
}

/** Parses one text per parameter. A missing text counts as empty. */
export function parseArgs(params: Param[], texts: string[]): ParsedArgs {
  const values: Value[] = []
  const errors = params.map((p, i) => {
    try {
      values.push(parseTextValue(p.type, texts[i] ?? ''))
      return null
    } catch (error) {
      return error instanceof Error ? error.message : 'Invalid value.'
    }
  })
  return { values: errors.every((e) => e === null) ? values : null, errors }
}
