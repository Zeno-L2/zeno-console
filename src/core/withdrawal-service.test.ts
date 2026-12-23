import { beforeAll, describe, expect, it } from 'vitest'
import { sha3_256 } from '@noble/hashes/sha3'
import { Hash, SettlementContract, Zenon, settlement } from 'znn-typescript-sdk'
import type { AccountBlockTemplate } from 'znn-typescript-sdk'
import { SettlementWriteService } from './settlement-write-service'
import { RelayPausedError, RelayRefusedError, WithdrawalService } from './withdrawal-service'
import type { WithdrawalDeps } from './withdrawal-service'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const cat = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]))
const u32 = (n: number) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255)
const u64 = (n: number) => cat(u32(Math.floor(n / 2 ** 32)), u32(n >>> 0))
const sha = (...p: Uint8Array[]) => sha3_256(cat(...p))

const ZNN_ASSET = '00'.repeat(22) + '14e66318c6318c6318c6'
const RECIPIENT = new Uint8Array(20).fill(7)
RECIPIENT[0] = 0

/** A 133-byte kind 1 withdrawal message (SPEC 27.4). */
function withdrawal(
  index: number,
  opts: { kind?: number; payloadLen?: number; zeroAmount?: boolean; recipient?: Uint8Array } = {}
): Uint8Array {
  const amount = new Uint8Array(32)
  amount[31] = opts.zeroAmount ? 0 : 9
  return cat(
    new Uint8Array(32).fill(0xc0), u64(index), u32(0), Uint8Array.of(opts.kind ?? 1), opts.recipient ?? RECIPIENT,
    Uint8Array.from(Buffer.from(ZNN_ASSET, 'hex')), amount, u32(opts.payloadLen ?? 0)
  )
}

// A two-message batch: root = H(0x01 || leaf0 || leaf1), leaf = H(0x00 || message).
const m0 = withdrawal(1)
const m1 = withdrawal(2)
const leaf0 = sha(Uint8Array.of(0), m0)
const leaf1 = sha(Uint8Array.of(0), m1)
const root = sha(Uint8Array.of(1), leaf0, leaf1)
const proof0 = cat(u32(1), Uint8Array.of(1), leaf1) // the sibling is the right node

const ID0 = settlement.outboxId(1, 5n, 1n, 0).toString()
const ID1 = settlement.outboxId(1, 5n, 2n, 0).toString()
const SIGNER = 'z1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqsggv2f'

interface Rig {
  service: WithdrawalService
  sent: AccountBlockTemplate[]
  signers: string[]
  state: {
    items: Record<string, unknown>[]
    pages: number
    proof: ReturnType<typeof answer>
    processed: Set<string>
    queue: string[]
    pause: {
      global: { relayPaused: boolean; relayEndHeight: number } | null
      domains: { domainId: number; relayPaused: boolean; relayEndHeight: number }[]
    }
    frontier: number
    finalizeAt: number
    settlementRoot: Hash | null
    batchMissing: boolean
    batchReads: number
    proofReads: number
    /** What the node holds of each send. */
    sends: Record<string, { received: boolean; refused?: boolean; createsInput: boolean }>
  }
}

/** A gateway answer whose root the gateway checked. */
function answer(outboxId: string, message: Uint8Array, inclusionProof: Uint8Array, domainId = 1) {
  return {
    outboxId,
    domainId,
    batchId: 5n,
    outboxRoot: hex(root),
    message: hex(message),
    inclusionProof: hex(inclusionProof),
    finalized: true,
    processedOutbox: false,
    check: { rootChecked: true },
  }
}

function rig(): Rig {
  const sent: AccountBlockTemplate[] = []
  const signers: string[] = []
  const state: Rig['state'] = {
    items: [],
    pages: 1,
    proof: answer(ID0, m0, proof0),
    processed: new Set(),
    queue: [],
    pause: { global: null, domains: [] },
    frontier: 100,
    finalizeAt: 0,
    settlementRoot: new Hash(Buffer.from(root)),
    batchMissing: false,
    batchReads: 0,
    proofReads: 0,
    sends: {},
  }
  const writer = new SettlementWriteService({ getZenon: () => Zenon.getInstance(), ensureInitialized: async () => undefined })
  const deps: WithdrawalDeps = {
    ledger: { getSend: async (hash) => state.sends[hash] ?? null },
    gateway: {
      client: async () =>
        ({
          getOutbox: async (filter: { cursor?: string | null }) => {
            const page = filter.cursor ? Number(filter.cursor) : 0
            const size = Math.ceil(state.items.length / state.pages) || 1
            return {
              items: state.items.slice(page * size, (page + 1) * size),
              nextCursor: page + 1 < state.pages ? String(page + 1) : null,
            }
          },
          getOutboxProof: async () => (state.proofReads++, state.proof),
        }) as never,
    },
    reads: {
      isOutboxProcessed: async (id) => state.processed.has(id.toString()),
      getReleaseQueue: async () => ({ list: state.queue.map((id) => ({ outboxId: Hash.parse(id) })) }),
      getPauseState: async () => state.pause as never,
      getFrontierHeight: async () => state.frontier,
      getBatch: async () => (state.batchReads++, state.batchMissing || !state.settlementRoot ? null : { outboxRoot: state.settlementRoot, finalizeAtHeight: state.finalizeAt }),
    },
    writer,
    wallet: {
      send: async (template, signer) => {
        sent.push(template)
        signers.push(signer)
        return { hash: 'cd'.repeat(32) }
      },
    },
  }
  return { service: new WithdrawalService(deps), sent, signers, state }
}

const sighash = (name: string) => SettlementContract.abi.getSighash(name).replace(/^0x/, '')

beforeAll(() => Zenon.setChainID(1))

describe('WithdrawalService relay', () => {
  it('proves the SDK rebuilds this batch root from the message and its proof', () => {
    expect(settlement.outboxProofRoot(m0, proof0).toString()).toBe(hex(root))
  })

  it('builds a RelayMessage for a proof that rebuilds the recorded root', async () => {
    const r = rig()
    const { template, batchId } = await r.service.prepareRelay(1, ID0)
    expect(batchId).toBe(5n)
    expect(Buffer.from(template.data).toString('hex').startsWith(sighash('RelayMessage'))).toBe(true)
  })

  it('builds a relay from the message bytes of the requested id and the answer\'s batch', async () => {
    const r = rig()
    const { template, batchId } = await r.service.prepareRelay(1, ID0)
    expect(batchId).toBe(5n)
    expect(Buffer.from(template.data).toString('hex')).toContain(hex(m0))
  })

  it('builds the relay block from the batch, message and inclusion proof of the checked answer', async () => {
    const r = rig()
    const { template } = await r.service.prepareRelay(1, ID0)
    const writer = new SettlementWriteService({ getZenon: () => Zenon.getInstance(), ensureInitialized: async () => undefined })
    const expected = writer.relayMessage(1, 5n, m0, proof0)
    expect(Buffer.from(template.data).toString('hex')).toBe(Buffer.from(expected.data).toString('hex'))
    expect(template.toAddress.toString()).toBe(expected.toAddress.toString())
  })

  it('accepts the requested id in capitals and relays the same message', async () => {
    const r = rig()
    const { template } = await r.service.prepareRelay(1, ID0.toUpperCase())
    expect(Buffer.from(template.data).toString('hex')).toContain(hex(m0))
  })

  it('refuses another withdrawal\'s message that the answer labels with the requested id', async () => {
    const r = rig()
    r.state.proof = answer(ID0, m1, cat(u32(0), Uint8Array.of(0), leaf0))
    await expect(r.service.relay(1, ID0, SIGNER)).rejects.toThrow(new RegExp(`${ID1}.*not ${ID0}`))
    expect(r.sent).toHaveLength(0)
  })

  it('builds the requested message even when the answer labels it with another id', async () => {
    const r = rig()
    r.state.proof = answer(ID1, m0, proof0)
    const { template } = await r.service.prepareRelay(1, ID0)
    expect(Buffer.from(template.data).toString('hex')).toContain(hex(m0))
  })

  it('refuses an answer that carries another withdrawal\'s message and proof, and sends nothing', async () => {
    const r = rig()
    r.state.proof = answer(ID1, m1, cat(u32(0), Uint8Array.of(0), leaf0))
    await expect(r.service.relay(1, ID0, SIGNER)).rejects.toThrow(RelayRefusedError)
    await expect(r.service.relay(1, ID0, SIGNER)).rejects.toThrow(new RegExp(`${ID1}.*not ${ID0}`))
    expect(r.sent).toHaveLength(0)
  })

  it('refuses an answer whose root the gateway did not check', async () => {
    const r = rig()
    r.state.proof = { outboxId: ID0, unverified: { ...r.state.proof }, check: { rootChecked: false } } as never
    await expect(r.service.prepareRelay(1, ID0)).rejects.toThrow(/does not hold this message's batch yet/)
  })

  it('refuses an answer for another domain', async () => {
    const r = rig()
    const other = settlement.outboxId(2, 5n, 1n, 0).toString()
    r.state.proof = answer(other, m0, proof0, 2)
    await expect(r.service.prepareRelay(1, other)).rejects.toThrow(/belongs to domain 2, not domain 1/)
  })

  it('sends the relay through the wallet', async () => {
    const r = rig()
    expect(await r.service.relay(1, ID0, SIGNER)).toBe('cd'.repeat(32))
    expect(r.sent).toHaveLength(1)
    expect(r.signers).toEqual([SIGNER])
  })

  it('refuses a relay while Settlement has relaying paused, reading no proof and sending nothing', async () => {
    const r = rig()
    r.state.pause = { global: { relayPaused: true, relayEndHeight: 500 }, domains: [] }
    const error = await r.service.relay(1, ID0, SIGNER).catch((e) => e)
    expect(error).toBeInstanceOf(RelayPausedError)
    expect(error).toBeInstanceOf(RelayRefusedError)
    expect(error.message).toContain('relaying paused')
    expect(r.state.proofReads).toBe(0)
    expect(r.sent).toHaveLength(0)
  })

  it('sends nothing and reads no proof when the pause state cannot be read', async () => {
    const r = rig()
    Object.defineProperty(r.state, 'pause', {
      get: () => {
        throw new Error('node down')
      },
    })
    const error = await r.service.relay(1, ID0, SIGNER).catch((e) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(RelayPausedError)
    expect(error.message).toBe('node down')
    expect(r.state.proofReads).toBe(0)
    expect(r.sent).toHaveLength(0)
  })

  it('relays once the pause has lapsed', async () => {
    const r = rig()
    r.state.pause = { global: { relayPaused: true, relayEndHeight: 90 }, domains: [] }
    expect(await r.service.relay(1, ID0, SIGNER)).toBe('cd'.repeat(32))
    expect(r.sent).toHaveLength(1)
  })

  it('refuses before any send when the proof does not rebuild the named root', async () => {
    const r = rig()
    const tampered = Uint8Array.from(proof0)
    tampered[10] ^= 1
    r.state.proof.inclusionProof = hex(tampered)
    await expect(r.service.relay(1, ID0, SIGNER)).rejects.toThrow(/does not rebuild the outbox root/)
    expect(r.sent).toHaveLength(0)
  })

  it('refuses when the root differs from the one Settlement recorded', async () => {
    const r = rig()
    r.state.settlementRoot = new Hash(Buffer.from(sha(Uint8Array.of(9))))
    await expect(r.service.relay(1, ID0, SIGNER)).rejects.toThrow(/does not match the one Settlement recorded/)
    expect(r.sent).toHaveLength(0)
  })

  it('refuses when Settlement does not know the batch', async () => {
    const r = rig()
    r.state.batchMissing = true
    await expect(r.service.relay(1, ID0, SIGNER)).rejects.toThrow(/no batch 5/)
  })

  it('refuses a malformed proof', async () => {
    const r = rig()
    r.state.proof.inclusionProof = hex(cat(proof0, Uint8Array.of(0)))
    await expect(r.service.relay(1, ID0, SIGNER)).rejects.toThrow(RelayRefusedError)
    await expect(r.service.relay(1, ID0, SIGNER)).rejects.toThrow(/malformed/)
    expect(r.sent).toHaveLength(0)
  })

  it('refuses a malformed proof before reading Settlement\'s batch entry', async () => {
    const r = rig()
    r.state.proof.inclusionProof = hex(cat(proof0, Uint8Array.of(0)))
    await expect(r.service.prepareRelay(1, ID0)).rejects.toThrow(RelayRefusedError)
    expect(r.state.batchReads).toBe(0)
  })

  it('refuses a message that is not a withdrawal Settlement registers', async () => {
    const r = rig()
    r.state.proof = answer(ID0, withdrawal(1, { zeroAmount: true }), proof0)
    await expect(r.service.relay(1, ID0, SIGNER)).rejects.toThrow(/Settlement would reject this message/)
    const contract = new Uint8Array(20).fill(7)
    contract[0] = 1
    r.state.proof = answer(ID0, withdrawal(1, { recipient: contract }), proof0)
    await expect(r.service.relay(1, ID0, SIGNER)).rejects.toThrow(/embedded contract/)
    r.state.proof = answer(ID0, withdrawal(1, { payloadLen: 4 }), proof0)
    await expect(r.service.relay(1, ID0, SIGNER)).rejects.toThrow(RelayRefusedError)
    expect(r.sent).toHaveLength(0)
  })

  it('refuses a relay while Settlement holds the batch as not final, even when the gateway\'s answer says final, and sends nothing', async () => {
    const r = rig()
    r.state.finalizeAt = 101
    const error = await r.service.prepareRelay(1, ID0).catch((e) => e)
    expect(error).toBeInstanceOf(RelayRefusedError)
    expect(error).not.toBeInstanceOf(RelayPausedError)
    expect(error.message).toMatch(/has not finalized batch 5/)
    expect(error.message).toContain('101')
    const relayError = await r.service.relay(1, ID0, SIGNER).catch((e) => e)
    expect(relayError).toBeInstanceOf(RelayRefusedError)
    expect(relayError).not.toBeInstanceOf(RelayPausedError)
    expect(relayError.message).toMatch(/has not finalized batch 5/)
    expect(relayError.message).toContain('101')
    expect(r.sent).toHaveLength(0)
  })

  it('builds the relay once the frontier reaches the batch\'s finalizeAtHeight', async () => {
    const r = rig()
    r.state.finalizeAt = 100
    const { batchId } = await r.service.prepareRelay(1, ID0)
    expect(batchId).toBe(5n)
  })

  it('lets a failed frontier read fail the build', async () => {
    const r = rig()
    Object.defineProperty(r.state, 'frontier', {
      get: () => {
        throw new Error('node down')
      },
    })
    const error = await r.service.prepareRelay(1, ID0).catch((e) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(RelayRefusedError)
    expect(error.message).toBe('node down')
  })
})

describe('WithdrawalService.release', () => {
  it('sends the ReleaseWithdrawals crank', async () => {
    const r = rig()
    r.state.queue = [ID0]
    expect(await r.service.hasQueued(1)).toBe(true)
    await r.service.release(1, SIGNER)
    expect(Buffer.from(r.sent[0].data).toString('hex').startsWith(sighash('ReleaseWithdrawals'))).toBe(true)
    expect(r.signers).toEqual([SIGNER])
  })

  it('sends nothing while the queue is empty, which Settlement refuses', async () => {
    const r = rig()
    expect(await r.service.hasQueued(1)).toBe(false)
    const refused = r.service.release(1, SIGNER)
    await expect(refused).rejects.toThrow(RelayRefusedError)
    await expect(refused).rejects.toThrow('No withdrawal of this domain waits for release')
    expect(r.sent).toEqual([])
  })

  it('sends nothing while relaying is paused, which Settlement refuses too', async () => {
    const r = rig()
    r.state.queue = [ID0]
    r.state.pause = { global: { relayPaused: true, relayEndHeight: 200 }, domains: [] }
    const refused = r.service.release(1, SIGNER)
    await expect(refused).rejects.toThrow(RelayPausedError)
    await expect(refused).rejects.toThrow('it would refuse this release')
    expect(r.sent).toEqual([])
  })

  it('says whether Settlement received a send, accepted or refused', async () => {
    const r = rig()
    r.state.sends = { ab: { received: false, createsInput: false }, cd: { received: true, refused: true, createsInput: false }, ef: { received: true, refused: false, createsInput: false } }
    expect(await r.service.received('missing')).toBe(false)
    expect(await r.service.received('ab')).toBe(false)
    expect(await r.service.received('cd')).toBe(true)
    expect(await r.service.received('ef')).toBe(true)
  })
})
