import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WASM_HEADER, contractModule, exportSection, section } from '../../test/wasm'
import { moduleProblem } from './module-check'

const vault = Uint8Array.from(readFileSync(join(__dirname, '../../test/fixtures/vault.wasm')))
const problem = (...bytes: number[]) => moduleProblem(Uint8Array.from(bytes))
const CONTRACT = exportSection(['run', 0], ['memory', 2])

describe('moduleProblem', () => {
  it('finds none in a contract', () => {
    expect(moduleProblem(vault)).toBeNull()
    expect(moduleProblem(contractModule(40_000))).toBeNull()
    expect(problem(...WASM_HEADER, ...CONTRACT)).toBeNull()
  })

  it.each([
    ['nothing', []],
    ['text', [...new TextEncoder().encode('fn main() {}')]],
    ['another version', [...WASM_HEADER.slice(0, 4), 2, 0, 0, 0, ...CONTRACT]],
  ])('refuses a file of %s', (_name, bytes) => {
    expect(problem(...bytes)).toBe('The file is not a WebAssembly module.')
  })

  it.each([
    ['before', [...section(0, [4, 0x6e, 0x61, 0x6d, 0x65]), ...CONTRACT]],
    ['after', [...CONTRACT, ...section(0, [4, 0x6e, 0x61, 0x6d, 0x65])]],
  ])('points to the built file for one with a custom section %s the others', (_name, sections) => {
    expect(problem(...WASM_HEADER, ...sections)).toContain('cargo zeno build writes to artifacts/')
  })

  it.each([
    ['no exports', []],
    ['no run', exportSection(['main', 0], ['memory', 2])],
    ['no memory', exportSection(['run', 0], ['mem', 2])],
    ['a run that is no function', exportSection(['run', 3], ['memory', 2])],
    ['a memory that is no memory', exportSection(['run', 0], ['memory', 3])],
  ])('says that a module with %s is no contract', (_name, sections) => {
    expect(problem(...WASM_HEADER, ...sections)).toContain('not a Zeno contract')
  })

  it('finds a contract that is cut off before its exports end, or inside a later section', () => {
    // The export section of the fixture ends at byte 204.
    for (let size = 0; size < 204; size++) expect(moduleProblem(vault.subarray(0, size)), `${size} bytes`).not.toBeNull()
    for (const size of [205, 5000, vault.length - 1]) {
      expect(moduleProblem(vault.subarray(0, size)), `${size} bytes`).toBe('The module is cut off or damaged.')
    }
  })

  it.each([
    ['a length of more than five bytes', [1, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00]],
    ['a length past the end', [1, 0xff, 0xff, 0xff, 0xff, 0x0f, 0]],
    ['more exports than there are', section(7, [9, 3, 0x72, 0x75, 0x6e, 0, 0])],
  ])('calls a module with %s damaged', (_name, sections) => {
    expect(problem(...WASM_HEADER, ...sections)).toBe('The module is cut off or damaged.')
  })
})
