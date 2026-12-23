/** `\0asm`, then version 1. */
const HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]
const CUSTOM_SECTION = 0
const EXPORT_SECTION = 7
const FUNCTION = 0
const MEMORY = 2

/** Reads a WebAssembly binary. It throws a RangeError where the bytes end too early. */
class Reader {
  at = 0
  constructor(private readonly bytes: Uint8Array) {}

  get done(): boolean {
    return this.at >= this.bytes.length
  }

  byte(): number {
    if (this.done) throw new RangeError()
    return this.bytes[this.at++]
  }

  /** An unsigned LEB128 number of up to 32 bits. */
  number(): number {
    let value = 0
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = this.byte()
      value += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) return value
    }
    throw new RangeError()
  }

  /** The next bytes, after the number that gives their count. */
  chunk(): Uint8Array {
    const end = this.number() + this.at
    if (end > this.bytes.length) throw new RangeError()
    const chunk = this.bytes.subarray(this.at, end)
    this.at = end
    return chunk
  }
}

/** The exports of an export section, each as its name and kind. */
function exportsOf(section: Uint8Array): Set<string> {
  const reader = new Reader(section)
  const found = new Set<string>()
  for (let left = reader.number(); left > 0; left--) {
    const name = new TextDecoder().decode(reader.chunk())
    found.add(`${name}:${reader.byte()}`)
    reader.number()
  }
  return found
}

/**
 * Why the runtime would refuse a module, as far as a look at its
 * sections tells, or null. It refuses the module only after the fee is
 * paid. "Test before deploy" finds what this does not.
 */
export function moduleProblem(bytes: Uint8Array): string | null {
  if (HEADER.some((byte, i) => bytes[i] !== byte)) return 'The file is not a WebAssembly module.'
  let exported = new Set<string>()
  try {
    const reader = new Reader(bytes.subarray(HEADER.length))
    while (!reader.done) {
      const id = reader.byte()
      const section = reader.chunk()
      if (id === CUSTOM_SECTION) {
        return 'The module has custom sections, which the runtime refuses. The compiler leaves them in the file under target/. Deploy the file that cargo zeno build writes to artifacts/.'
      }
      if (id === EXPORT_SECTION) exported = exportsOf(section)
    }
  } catch (err) {
    if (!(err instanceof RangeError)) throw err
    return 'The module is cut off or damaged.'
  }
  if (!exported.has(`run:${FUNCTION}`) || !exported.has(`memory:${MEMORY}`)) {
    return 'The module is not a Zeno contract: it has to export a function "run" and a memory "memory".'
  }
  return null
}
