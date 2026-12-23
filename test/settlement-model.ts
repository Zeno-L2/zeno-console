import { Hash, SETTLEMENT_ADDRESS, SettlementContract } from 'znn-typescript-sdk'

const selectorOf = (name: string) => SettlementContract.abi.getSighash(name).replace(/^0x/, '')
const KINDS: Record<string, 'start' | 'chunk' | 'finalize'> = {
  [selectorOf('ChunkedInputStart')]: 'start',
  [selectorOf('ChunkedInputChunk')]: 'chunk',
  [selectorOf('ChunkedInputFinalize')]: 'finalize',
}
/** The momentums after which a record expires. */
const EXPIRY = 2880

interface Block {
  height: number
  hash: string
  kind: 'start' | 'chunk' | 'finalize'
  data: Buffer
  /** The chunk's index, or the number of chunks of a start. */
  index: number
  /** It is in a momentum. Until then the node lists it, but does not find it by its hash. */
  isConfirmed: boolean
  /** Undefined until Settlement has received it. */
  taken?: boolean
  /** Settlement's receive block is in a momentum. The record counts it before that, the send names it only then. */
  isPaired?: boolean
}
interface ChunkedRecord {
  height: number
  chunks: Set<number>
  count: number
}
interface View {
  momentum: number
  blocks: Block[]
  record: ChunkedRecord | null
}

/**
 * One account's chunked deploy on L1, for tests that try many orders of
 * events. It follows the chunked input methods of settlement.go: one record
 * at a time, a start refused while it lives, a chunk taken once, and a
 * finalize that takes a complete record away and pays the fee.
 */
export class SettlementModel {
  private momentum = 100
  private readonly blocks: Block[] = []
  private record: ChunkedRecord | null = null
  /** The finalizes that Settlement took. Each has paid the fee. */
  paid = 0
  /** What an up-to-date node has shown, a view for each change. */
  readonly views: View[] = []

  constructor() {
    this.show()
  }

  private show() {
    const record = this.record && { ...this.record, chunks: new Set(this.record.chunks) }
    this.views.push({ momentum: this.momentum, blocks: this.blocks.map((b) => ({ ...b })), record })
  }

  publish(template: { data: Uint8Array }): Block {
    const data = Buffer.from(template.data)
    const word = (i: number) => Number(BigInt(`0x${data.subarray(4 + i * 32, 36 + i * 32).toString('hex')}`))
    const kind = KINDS[data.subarray(0, 4).toString('hex')]
    const height = this.blocks.length + 1
    const index = kind === 'start' ? word(5) : kind === 'chunk' ? word(2) : 0
    const block: Block = { height, hash: height.toString(16).padStart(64, 'a'), kind, data, index, isConfirmed: false }
    this.blocks.push(block)
    this.show()
    return block
  }

  /** Each momentum confirms what is published, then Settlement receives it. Its own blocks are in the next momentum. */
  tick(momentums = 1) {
    for (let i = 0; i < momentums; i++) {
      this.momentum++
      for (const block of this.blocks) Object.assign(block, { isConfirmed: true, isPaired: block.taken !== undefined })
      this.show()
      for (const block of this.blocks) block.taken ??= this.receive(block)
      this.show()
    }
  }

  /** Lets the record of what was sent so far expire. */
  expire() {
    this.tick(3)
    this.momentum += EXPIRY
    this.show()
  }

  private receive({ kind, index }: Block): boolean {
    const live = this.record && this.momentum < this.record.height + EXPIRY ? this.record : null
    if (kind === 'start') {
      if (live) return false
      this.record = { height: this.momentum, chunks: new Set(), count: index }
      return true
    }
    if (kind === 'chunk') {
      if (!live || live.chunks.has(index)) return false
      live.chunks.add(index)
      return true
    }
    if (live?.chunks.size !== live?.count || !live) return false
    this.record = null
    this.paid++
    return true
  }

  /** What a node answers that is `lag` views behind. */
  node(lag: () => number) {
    const view = () => this.views[Math.max(0, this.views.length - 1 - lag())]
    const answer = (b: Block) => ({
      hash: Hash.parse(b.hash),
      height: b.height,
      toAddress: SETTLEMENT_ADDRESS,
      data: b.data,
      pairedAccountBlock: !b.isPaired ? undefined : { data: Buffer.from([0, 0, 0, 0, 0, 0, 0, b.taken ? 1 : 2]) },
    })
    return {
      shows: (hash: string) => view().blocks.some((b) => b.hash === hash),
      record: async () => {
        const { record, momentum } = view()
        return record && { receivedCount: record.chunks.size, isExpired: momentum >= record.height + EXPIRY, plasmaLimit: 1, expiresAtHeight: record.height + EXPIRY }
      },
      ledger: {
        getAccountBlockByHash: async (hash: Hash) => {
          const block = view().blocks.find((b) => b.hash === hash.toString() && b.isConfirmed)
          return block ? answer(block) : null
        },
        getAccountBlocksByHeight: async (_address: unknown, height: number, count: number) => ({
          list: view().blocks.filter((b) => b.height >= height && b.height < height + count).map(answer),
        }),
      },
    }
  }
}
