/** A WebAssembly section: its id, its length as LEB128, and `body`. */
export function section(id: number, body: number[]): number[] {
  const length: number[] = []
  let left = body.length
  do {
    length.push((left & 0x7f) | (left > 0x7f ? 0x80 : 0))
    left >>= 7
  } while (left > 0)
  return [id, ...length, ...body]
}

/** An export section of `[name, kind]` entries. */
export const exportSection = (...entries: [string, number][]): number[] =>
  section(7, [entries.length, ...entries.flatMap(([name, kind]) => [name.length, ...new TextEncoder().encode(name), kind, 0])])

export const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]

/** A module of `size` bytes, above 20 000, that looks like a contract: it exports `run` and `memory`. */
export function contractModule(size: number): Uint8Array {
  const start = [...WASM_HEADER, ...exportSection(['run', 0], ['memory', 2])]
  // The id and the length of the code section take four bytes at this size.
  const code = Array.from({ length: size - start.length - 4 }, (_, i) => (i * 3) % 251)
  return Uint8Array.from([...start, ...section(10, code)])
}
