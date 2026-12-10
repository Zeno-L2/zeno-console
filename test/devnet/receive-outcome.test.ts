import { describe, expect, it } from 'vitest'
import { Address, Hash } from 'znn-typescript-sdk'
import { receiveOutcome, sendSigner } from './receive-outcome'

const SEND = 'aa'.repeat(32)
const RECEIVE = 'bb'.repeat(32)
const SIGNER = 'z1qxemdeddedxplasmaxxxxxxxxxxxxxxxxsctrp'

/** A ledger holding one send, received with `data`. */
function ledgerOf(data: Uint8Array) {
  const receive = { hash: Hash.parse(RECEIVE), data, confirmationDetail: { numConfirmations: 1 } }
  const send = { hash: Hash.parse(SEND), address: Address.parse(SIGNER), pairedAccountBlock: receive }
  const blocks: Record<string, unknown> = { [SEND]: send, [RECEIVE]: receive }
  return { getAccountBlockByHash: async (hash: Hash) => (blocks[hash.toString()] ?? null) as never }
}

const u64 = (value: bigint) => {
  const out = Buffer.alloc(8)
  out.writeBigUInt64BE(value)
  return new Uint8Array(out)
}

describe('receiveOutcome', () => {
  it('reads 8 bytes holding 1, big-endian, as accepted', async () => {
    expect(await receiveOutcome(ledgerOf(u64(1n)), SEND, 1000, 1)).toBe('accepted')
  })

  it('reads 8 bytes holding 0 as refused', async () => {
    expect(await receiveOutcome(ledgerOf(u64(0n)), SEND, 1000, 1)).toBe('refused')
  })

  it('reads empty data as refused', async () => {
    expect(await receiveOutcome(ledgerOf(new Uint8Array()), SEND, 1000, 1)).toBe('refused')
  })

  it('times out while the send has no receive', async () => {
    const ledger = { getAccountBlockByHash: async () => ({ hash: Hash.parse(SEND) }) as never }
    await expect(receiveOutcome(ledger, SEND, 0, 1)).rejects.toThrow(/timed out waiting for the receive of/)
  })
})

describe('sendSigner', () => {
  it('gives the address that signed the send', async () => {
    expect(await sendSigner(ledgerOf(u64(1n)), SEND)).toBe(SIGNER)
  })

  it('fails for a send the node does not hold', async () => {
    await expect(sendSigner(ledgerOf(u64(1n)), 'cc'.repeat(32))).rejects.toThrow(/does not hold the send/)
  })
})
