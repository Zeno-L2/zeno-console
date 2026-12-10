// @vitest-environment node
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LIES, startLyingGateway } from './lying-gateway'

type Json = Record<string, unknown>

/** A JSON-RPC upstream answering each request from `answers`. */
function upstream(answers: Record<string, unknown>) {
  const seen: Json[] = []
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (c: Buffer) => chunks.push(c))
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json | Json[]
      const one = (q: Json): Json => ({ jsonrpc: '2.0', id: q.id, result: structuredClone(answers[String(q.method)]) })
      seen.push(...(Array.isArray(body) ? body : [body]))
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)))
    })
  })
  return {
    seen,
    start: () => new Promise<string>((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))),
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const post = async (url: string, body: unknown) => (await fetch(url, { method: 'POST', body: JSON.stringify(body) })).json() as Promise<Json | Json[]>

describe('the lying gateway proxy', () => {
  const answers = {
    zeno_getHead: { domainId: 1, pending: { batchId: '5' }, verified: false },
    zeno_chainInfo: { profiles: [{ features: { upgrade: true } }] },
    zeno_other: { value: 1 },
    zeno_text: 'plain',
    zeno_getOutbox: null,
  }
  const up = upstream(answers)
  let proxy: Awaited<ReturnType<typeof startLyingGateway>>

  beforeEach(async () => {
    proxy = await startLyingGateway(await up.start())
  })
  afterEach(async () => {
    await proxy.close()
    await up.stop()
  })

  const head = (id = 1) => ({ jsonrpc: '2.0', id, method: 'zeno_getHead', params: [1] })

  it('forwards an answer unchanged while it lies on nothing', async () => {
    expect(await post(proxy.url, head())).toEqual({ jsonrpc: '2.0', id: 1, result: answers.zeno_getHead })
  })

  it('lies on the method it is set to and on no other', async () => {
    proxy.lie('zeno_getHead')
    const lied = (await post(proxy.url, head())) as { result: { verified: boolean; pending: { batchId: string }; domainId: number } }
    expect(lied.result.verified).toBe(true)
    expect(lied.result.pending.batchId).toBe('105')
    expect(lied.result.domainId).toBe(1)
    expect(await post(proxy.url, { jsonrpc: '2.0', id: 2, method: 'zeno_other', params: [] })).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: answers.zeno_other,
    })
  })

  it('stops lying when set to null and when set to another method', async () => {
    proxy.lie('zeno_getHead')
    proxy.lie(null)
    expect(await post(proxy.url, head())).toEqual({ jsonrpc: '2.0', id: 1, result: answers.zeno_getHead })
    proxy.lie('zeno_chainInfo')
    expect(await post(proxy.url, head())).toEqual({ jsonrpc: '2.0', id: 1, result: answers.zeno_getHead })
  })

  it('lies only on the matching request of a batch', async () => {
    proxy.lie('zeno_getHead')
    const reply = (await post(proxy.url, [head(1), { jsonrpc: '2.0', id: 2, method: 'zeno_other', params: [] }])) as Json[]
    expect((reply.find((r) => r.id === 1) as { result: { verified: boolean } }).result.verified).toBe(true)
    expect(reply.find((r) => r.id === 2)).toEqual({ jsonrpc: '2.0', id: 2, result: answers.zeno_other })
  })

  it('leaves an answer that is not an object as it is, even for a method it has a lie for', async () => {
    proxy.lie('zeno_getOutbox')
    expect(await post(proxy.url, { jsonrpc: '2.0', id: 3, method: 'zeno_getOutbox', params: [] })).toEqual({ jsonrpc: '2.0', id: 3, result: null })
  })

  it('records every method it forwards', async () => {
    await post(proxy.url, head())
    await post(proxy.url, { jsonrpc: '2.0', id: 2, method: 'zeno_other', params: [] })
    expect([...proxy.methods()].sort()).toEqual(['zeno_getHead', 'zeno_other'])
  })

  it('records a method as lied on only when it answered with the lie applied', async () => {
    proxy.lie('zeno_getOutbox')
    await post(proxy.url, { jsonrpc: '2.0', id: 1, method: 'zeno_getOutbox', params: [] })
    proxy.lie('zeno_other')
    await post(proxy.url, { jsonrpc: '2.0', id: 2, method: 'zeno_other', params: [] })
    proxy.lie('zeno_getHead')
    await post(proxy.url, [head(3), { jsonrpc: '2.0', id: 4, method: 'zeno_chainInfo', params: [] }])
    expect([...proxy.methods()].sort()).toEqual(['zeno_chainInfo', 'zeno_getHead', 'zeno_getOutbox', 'zeno_other'])
    expect([...proxy.lied()]).toEqual(['zeno_getHead'])
  })

  it('answers a browser preflight without forwarding it', async () => {
    const before = up.seen.length
    const response = await fetch(proxy.url, { method: 'OPTIONS' })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
    expect(up.seen.length).toBe(before)
  })

  it('answers 502 when the upstream is gone', async () => {
    await up.stop()
    const response = await fetch(proxy.url, { method: 'POST', body: JSON.stringify(head()) })
    expect(response.status).toBe(502)
    await up.start()
  })
})

describe('what each lie changes', () => {
  const samples: Record<string, Json> = {
    zeno_getOutbox: { verified: false, items: [{ amount: '250', verified: false, extra: { verified: false } }] },
    zeno_getHead: { domainId: 1, verified: false, pending: { batchId: '5' } },
    zeno_getInputs: { verified: false, domainId: 1, items: [{ verified: false, index: 4 }] },
    zeno_getEvents: { verified: false, domainId: 1, items: [{ verified: false, index: 4 }] },
    zeno_getStateAt: { verified: false, domainId: 1, nested: { verified: false, height: 7 } },
    zeno_simulate: { verified: false, gasUsed: '5' },
  }

  it.each(Object.entries(samples))('%s claims every answer verified and changes an integer or amount', (method, sample) => {
    const lied = LIES[method].apply(structuredClone(sample)) as Json
    expect(lied).not.toEqual(sample)
    const claims: unknown[] = []
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk)
      else if (typeof value === 'object' && value !== null) {
        for (const [key, child] of Object.entries(value)) {
          if (key === 'verified') claims.push(child)
          else walk(child)
        }
      }
    }
    walk(lied)
    expect(claims.length).toBeGreaterThan(0)
    expect(claims.every((claim) => claim === true)).toBe(true)
  })

  it('zeno_getOutbox sets each item amount to 1 and leaves the other fields', () => {
    const lied = LIES.zeno_getOutbox.apply(structuredClone(samples.zeno_getOutbox)) as { items: Json[] }
    expect(lied.items[0].amount).toBe('1')
    expect(lied.items[0].extra).toEqual({ verified: true })
  })

  it('bumps the first integer whether it is a number or a decimal string under a u64 key, and skips amounts, payloads and hashes', () => {
    const head = LIES.zeno_getHead.apply({ domainId: 1, hash: '1234', amount: '250', payload: '00', pending: { batchId: '5' }, verified: false }) as Json
    expect(head.pending).toEqual({ batchId: '105' })
    expect(head.hash).toBe('1234')
    expect(head.amount).toBe('250')
    expect(head.payload).toBe('00')
    expect(head.domainId).toBe(1)
    const inputs = LIES.zeno_getInputs.apply({ domainId: 1, items: [{ eventCount: 2, globalInputIndex: '18446744073709551515' }], verified: false }) as { items: Json[] }
    expect(inputs.items[0]).toEqual({ eventCount: 102, globalInputIndex: '18446744073709551515' })
    const state = LIES.zeno_getStateAt.apply({ domainId: 1, batchId: '18446744073709551515', verified: false }) as Json
    expect(state.batchId).toBe('18446744073709551615')
  })

  it('keeps the lied gas a decimal string', () => {
    const lied = LIES.zeno_getReceipt.apply({ receipt: { gasUsed: '7' } }) as { receipt: Json }
    expect(lied.receipt.gasUsed).toBe('8')
  })

  it('zeno_getReceiptSidecar changes the last digit of the sidecar and nothing else', () => {
    const sample = { domainId: 1, batchId: '0', verified: false, daHash: 'ab', sidecar: '00ff10' }
    expect(LIES.zeno_getReceiptSidecar.apply(structuredClone(sample))).toEqual({ ...sample, sidecar: '00ff11' })
  })

  it('zeno_chainInfo negates the features at any depth and nothing else', () => {
    const sample = { features: { a: true, b: false }, profiles: [{ features: { c: true }, flag: true }], other: false }
    expect(LIES.zeno_chainInfo.apply(structuredClone(sample))).toEqual({
      features: { a: false, b: true },
      profiles: [{ features: { c: false }, flag: true }],
      other: false,
    })
  })
})
