import { Hash } from 'znn-typescript-sdk'
import type { Zenon } from 'znn-typescript-sdk'
import { until } from './waits'

type Ledger = Pick<Zenon['ledger'], 'getAccountBlockByHash'>

/**
 * Whether Settlement accepted the send: its receive's data is 8 bytes
 * reading 1, big-endian.
 */
export async function receiveOutcome(
  ledger: Ledger,
  sendHash: string,
  timeoutMs: number,
  intervalMs?: number
): Promise<'accepted' | 'refused'> {
  const receive = await until(`the receive of ${sendHash}`, timeoutMs, async () =>
    (await ledger.getAccountBlockByHash(Hash.parse(sendHash)))?.pairedAccountBlock ?? undefined,
    { intervalMs }
  )
  const confirmed = await until(`the confirmation of ${receive.hash.toString()}`, timeoutMs, async () => {
    const block = await ledger.getAccountBlockByHash(receive.hash)
    return block?.confirmationDetail ? block : undefined
  }, { intervalMs })
  const data = Buffer.from(confirmed.data ?? [])
  return data.length === 8 && data.readBigUInt64BE() === 1n ? 'accepted' : 'refused'
}

/** The address that signed the send, as the node holds it. */
export async function sendSigner(ledger: Ledger, sendHash: string): Promise<string> {
  const send = await ledger.getAccountBlockByHash(Hash.parse(sendHash))
  if (!send) throw new Error(`The node does not hold the send ${sendHash}.`)
  return send.address.toString()
}
