import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha3_256 } from '@noble/hashes/sha3'
import { describe, expect, it } from 'vitest'
import { U64_KEYS, calls } from './replay-client'

const dir = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures')

/** SHA-256 of each file in test/fixtures, and where it is copied from. */
const FIXTURES: Record<string, { sha256: string; source: string }> = {
  'gateway-go.json': {
    sha256: 'a1d7fcda1d318ea9bfcbed075f81765d10b5096606efa08d3d878545c088a642',
    source: 'zeno-executor internal/gateway TestDumpGatewaySdkFixture at f229340 (go-zenon 1622f433); equal to zeno-client-ts test/fixtures/gateway/gateway-go.json',
  },
  'settlement-send-applied.json': {
    sha256: 'c2ee262242dbffe476743087c0f4bb880517b3b89651ba1ac56c3de2c2a1d70c',
    source: `ledger.getAccountBlockByHash with params ["1ba6ae2cdb014e216bad23ab98b518853ae0580802766471401c33f54ca5e69b"] on the devnet node's RPC port, a pause send Settlement applied; added to zeno-console by b472603 (Sun Oct 25 16:39:39 2026 +0000); go-zenon commit not recorded`,
  },
  'settlement-send-refused.json': {
    sha256: '2c36873ee35260ec58a9b48db817ab87062fc5ed57621e38887f58f75d496c96',
    source: `ledger.getAccountBlockByHash with params ["402be102b004cb5196ee17a3dd0040bacf63b2fac5b06592b3395b72dfd51652"] on the devnet node's RPC port, a pause send Settlement refused; added to zeno-console by b472603 (Sun Oct 25 16:39:39 2026 +0000); go-zenon commit not recorded`,
  },
  'settlement-rpc-go.json': {
    sha256: 'fe1ca94e97fb65eca25743e5d20e7fc5848aae6db914203cf0893733aa92a0f5',
    source: 'znn-typescript-sdk test/fixtures/settlement-rpc-go.json',
  },
  'vault.interface.json': {
    sha256: '76184f7bdaf5913fc067cfba9cb3dd18c3327a3e6c7b5c12c474029ff2903915',
    source: 'zeno-contract-sdk-rs examples/vault/artifacts/vault.interface.json',
  },
  'vault.wasm': {
    sha256: '03a69b05e5f04d8755f6ca837eb7e795406ab18c500265d712253f504ef5344f',
    source: 'zeno-contract-sdk-rs examples/vault/artifacts/vault.wasm',
  },
}

/**
 * SHA-256 of each built-in interface file in src/core/known-interfaces,
 * each equal to the artifact of zeno-contract-sdk-rs at af3ca6a.
 */
const KNOWN_INTERFACES: Record<string, { sha256: string; source: string }> = {
  'vault.interface.json': {
    sha256: '76184f7bdaf5913fc067cfba9cb3dd18c3327a3e6c7b5c12c474029ff2903915',
    source: 'zeno-contract-sdk-rs examples/vault/artifacts/vault.interface.json',
  },
  'counter.interface.json': {
    sha256: '5f2dcc4e1d72cc4636fa294e9083c8b0d02d20bc63bd5d1d936e70583ea8238b',
    source: 'zeno-contract-sdk-rs examples/counter/artifacts/counter.interface.json',
  },
  'counter-v2.interface.json': {
    sha256: '3da8a888fd3ee244f109669f0ea90ac43275b4f891e9769ed3c18626e1e51aec',
    source: 'zeno-contract-sdk-rs examples/counter/artifacts/counter-v2.interface.json',
  },
}

const knownDir = resolve(dirname(fileURLToPath(import.meta.url)), '../src/core/known-interfaces')

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

describe('test fixtures', () => {
  it('pins every copied fixture', () => {
    expect(readdirSync(dir).sort()).toEqual(Object.keys(FIXTURES).sort())
    for (const [name, { sha256: pinned, source }] of Object.entries(FIXTURES)) {
      const message = `test/fixtures/${name} changed. Copy it again from ${source}, or pin the new copy.`
      expect(sha256(readFileSync(resolve(dir, name))), message).toBe(pinned)
    }
  })

  it("records every gateway u64 as a decimal string and the gateway's refusal of a numeric one", () => {
    const bad: string[] = []
    const walk = (value: unknown, where: string) => {
      if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${where}[${i}]`))
      else if (typeof value === 'object' && value !== null) {
        for (const [key, item] of Object.entries(value)) {
          if (U64_KEYS.has(key) && item !== null && !(typeof item === 'string' && /^(?:0|[1-9][0-9]*)$/.test(item))) {
            bad.push(`${where}.${key}`)
          }
          walk(item, `${where}.${key}`)
        }
      }
    }
    for (const c of calls) walk(c.response.result, c.name)
    expect(bad).toEqual([])
    const named = (name: string) => calls.find((c) => c.name === name)
    expect(named('error batch id as number')?.params).toEqual([1, 0])
    expect(named('error batch id as number')?.response.error?.code).toBe(-32602)
    expect(named('getBatch by id max u64')?.params).toEqual([1, '18446744073709551615'])
    expect(named('getBatch by id max u64')?.response.error?.code).toBe(-32004)
  })

  it('pins every built-in interface file', () => {
    expect(readdirSync(knownDir).sort()).toEqual(Object.keys(KNOWN_INTERFACES).sort())
    for (const [name, { sha256: pinned, source }] of Object.entries(KNOWN_INTERFACES)) {
      const message = `src/core/known-interfaces/${name} changed. Copy it again from ${source} at af3ca6a, or pin the new copy.`
      expect(sha256(readFileSync(resolve(knownDir, name))), message).toBe(pinned)
    }
  })

  it("matches the vault interface's code_hash to the SHA3-256 of vault.wasm", () => {
    const iface = JSON.parse(readFileSync(resolve(knownDir, 'vault.interface.json'), 'utf8')) as { code_hash: string }
    const digest = Buffer.from(sha3_256(Uint8Array.from(readFileSync(resolve(dir, 'vault.wasm'))))).toString('hex')
    expect(iface.code_hash.toLowerCase()).toBe(digest)
  })

  it('detects a changed copy', () => {
    const bytes = Uint8Array.from(readFileSync(resolve(dir, 'vault.wasm')))
    bytes[0] ^= 1
    expect(sha256(bytes)).not.toBe(FIXTURES['vault.wasm'].sha256)
  })
})
