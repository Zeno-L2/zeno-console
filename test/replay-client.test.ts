import { describe, expect, it } from 'vitest'
import { GatewayClient } from 'zeno-client'
import { call, decoded, recordedSends, replayClient, settlementFromGateway, wire } from './replay-client'

describe('the replay client decodes a recorded answer as the client does', () => {
  const client = new GatewayClient(replayClient().client, { settlement: settlementFromGateway(), sends: recordedSends })
  const raw = (name: string) => call(name).response.result

  it('gives getHead, getInputs and getReceipt the shape the client returns', async () => {
    const head = (await client.getHead(1)) as { unverified: unknown }
    expect(decoded(raw('getHead'))).toEqual(head.unverified)
    const inputs = (await client.getInputs(call('getInputs by contract').params[0] as never)) as { unverified: unknown }
    expect(decoded(raw('getInputs by contract'))).toEqual(inputs.unverified)
    const receipt = (await client.getReceipt(call('getReceipt success').params[0] as never)) as { unverified: unknown }
    expect(decoded(raw('getReceipt success'))).toEqual(receipt.unverified)
  })

  it('gives getBatch latest the commitments, range and inputs the client returns', async () => {
    const batch = decoded<Record<string, unknown>>(raw('getBatch latest'))
    const answer = await client.getBatch(1)
    expect('unproven' in answer).toBe(true)
    if (!('unproven' in answer)) return
    expect(answer.check.rootChecked).toBe(true)
    expect(answer.batchId).toEqual(batch.batchId)
    expect(answer.unproven).toEqual({ firstInputSeq: batch.firstInputSeq, lastInputSeq: batch.lastInputSeq, inputs: batch.inputs })
  })

  it('turns back into the recorded answer through wire', () => {
    for (const name of ['getHead', 'getInputs by contract', 'getReceipt success', 'getBatch latest']) {
      expect(wire(decoded(raw(name)))).toEqual(raw(name))
    }
  })
})
