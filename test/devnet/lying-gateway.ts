import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export type LieKind = 'checked' | 'gatewayWord'

export interface Lie {
  kind: LieKind
  /** Returns the lied result; `result` is a copy it may change. */
  apply(result: Record<string, unknown>): unknown
}

type Json = Record<string, unknown>

/** `text` with its last hex digit replaced by the next one. */
const flipLastDigit = (text: unknown): unknown => {
  if (typeof text !== 'string' || text === '') return text
  const last = text[text.length - 1]
  return text.slice(0, -1) + ((parseInt(last, 16) + 1) % 16).toString(16)
}

/** Sets every `verified` in `value`, at any depth, to true. */
const claimVerified = (value: unknown): void => {
  if (Array.isArray(value)) value.forEach(claimVerified)
  else if (typeof value === 'object' && value !== null) {
    const record = value as Json
    for (const key of Object.keys(record)) {
      if (key === 'verified') record[key] = true
      else claimVerified(record[key])
    }
  }
}

/** The keys whose value is a u64 decimal string on the wire. */
const U64_KEYS = new Set(['batchId', 'firstInputSeq', 'lastInputSeq', 'inconsistentAt', 'globalInputIndex', 'inputIndex', 'gasUsed', 'momentumHeight', 'momentumTime', 'plasmaLimit', 'totalSize', 'bytes', 'purchased', 'used'])

const DECIMAL = /^(?:0|[1-9][0-9]*)$/

/**
 * Adds 100 to the first integer in `value`, in key order, skipping
 * `domainId`, which routes the request: a JSON number under any key,
 * or a decimal string under a u64 key, which stays a string. Returns
 * whether one was found.
 */
const bumpFirstInteger = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(bumpFirstInteger)
  if (typeof value !== 'object' || value === null) return false
  const record = value as Json
  for (const key of Object.keys(record)) {
    const child = record[key]
    if (typeof child === 'number' && key !== 'domainId') {
      record[key] = child + 100
      return true
    }
    if (typeof child === 'string' && U64_KEYS.has(key) && DECIMAL.test(child)) {
      record[key] = (BigInt(child) + 100n).toString()
      return true
    }
    if (bumpFirstInteger(child)) return true
  }
  return false
}

/** Negates every boolean under a `features` key, at any depth. */
const negateFeatures = (value: unknown, inside = false): void => {
  if (Array.isArray(value)) value.forEach((v) => negateFeatures(v, inside))
  else if (typeof value === 'object' && value !== null) {
    const record = value as Json
    for (const key of Object.keys(record)) {
      if (inside && typeof record[key] === 'boolean') record[key] = !record[key]
      else negateFeatures(record[key], inside || key === 'features')
    }
  }
}

const withRootDigit = (field: string): Lie['apply'] => (result) => {
  result[field] = flipLastDigit(result[field])
  return result
}

/** One lie per gateway method the suite's steps consume. */
export const LIES: Record<string, Lie> = {
  zeno_read: { kind: 'checked', apply: withRootDigit('postStateRoot') },
  zeno_getProof: { kind: 'checked', apply: withRootDigit('postStateRoot') },
  zeno_getReceipt: {
    kind: 'checked',
    apply: (result) => {
      const receipt = result.receipt as Json
      receipt.gasUsed = (BigInt(String(receipt.gasUsed)) + 1n).toString()
      return result
    },
  },
  // The receipt check of the tracker rebuilds the root from the
  // receipt and the input, so it never reads the answer's own
  // `receiptRoot`; both proof checks read `inputData`.
  zeno_getReceiptProof: { kind: 'checked', apply: withRootDigit('inputData') },
  // The receipt check hashes the sidecar to the receiptRoot that
  // Settlement recorded for the batch.
  zeno_getReceiptSidecar: { kind: 'checked', apply: withRootDigit('sidecar') },
  zeno_getBatch: { kind: 'checked', apply: withRootDigit('receiptRoot') },
  zeno_getOutboxProof: { kind: 'checked', apply: withRootDigit('message') },
  zeno_getOutbox: {
    kind: 'gatewayWord',
    apply: (result) => {
      claimVerified(result)
      for (const item of (result.items as Json[] | undefined) ?? []) item.amount = '1'
      return result
    },
  },
  zeno_getHead: {
    kind: 'gatewayWord',
    apply: (result) => {
      claimVerified(result)
      bumpFirstInteger(result)
      return result
    },
  },
  zeno_chainInfo: {
    kind: 'gatewayWord',
    apply: (result) => {
      negateFeatures(result)
      return result
    },
  },
  zeno_getInputs: {
    kind: 'gatewayWord',
    apply: (result) => {
      claimVerified(result)
      bumpFirstInteger(result)
      return result
    },
  },
  zeno_getEvents: {
    kind: 'gatewayWord',
    apply: (result) => {
      claimVerified(result)
      bumpFirstInteger(result)
      return result
    },
  },
  zeno_getStateAt: {
    kind: 'gatewayWord',
    apply: (result) => {
      claimVerified(result)
      bumpFirstInteger(result)
      return result
    },
  },
  zeno_simulate: {
    kind: 'gatewayWord',
    apply: (result) => {
      claimVerified(result)
      bumpFirstInteger(result)
      return result
    },
  },
}

/** Methods with no lie row, each with the reason it needs none. */
export const NOT_LIED: Record<string, string> = {
  zeno_getBundle:
    'Only the Playground page sends it, no step opens the Playground, and the client checks a bundle against its daHash.',
  zeno_subscribe:
    "The client subscribes only over a WebSocket gateway URL, and the suite's gateway is the HTTP proxy, so it is never sent.",
  zeno_unsubscribe: 'It ends a subscription, which the client never opens over the HTTP proxy.',
  zeno_subscription: 'It is the notification a gateway pushes over WebSocket, never a request.',
}

const readBody = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })

/** An HTTP JSON-RPC proxy of `upstream` on 127.0.0.1. */
export async function startLyingGateway(upstream: string): Promise<{
  url: string
  /** Lies on that method's results until set again; null stops. */
  lie(method: string | null): void
  /** Every method forwarded since the proxy started. */
  methods(): Set<string>
  /**
   * Every method answered with a lie applied since the proxy
   * started.
   */
  lied(): Set<string>
  close(): Promise<void>
}> {
  let lying: string | null = null
  const seen = new Set<string>()
  const liedOn = new Set<string>()

  const answer = (request: Json, reply: Json): Json => {
    const method = String(request.method)
    seen.add(method)
    const lie = lying === method ? LIES[method] : undefined
    if (lie && typeof reply.result === 'object' && reply.result !== null) {
      liedOn.add(method)
      return { ...reply, result: lie.apply(structuredClone(reply.result) as Json) }
    }
    return reply
  }

  const server = createServer(async (incoming: IncomingMessage, outgoing: ServerResponse) => {
    outgoing.setHeader('Access-Control-Allow-Origin', '*')
    outgoing.setHeader('Access-Control-Allow-Headers', '*')
    if (incoming.method === 'OPTIONS') {
      outgoing.statusCode = 204
      outgoing.end()
      return
    }
    try {
      const body = await readBody(incoming)
      const forwarded = await fetch(upstream, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      })
      const reply = (await forwarded.json()) as Json | Json[]
      const requests = JSON.parse(body) as Json | Json[]
      const lied = Array.isArray(reply)
        ? reply.map((r) => answer((requests as Json[]).find((q) => q.id === r.id) ?? {}, r))
        : answer(requests as Json, reply)
      outgoing.setHeader('Content-Type', 'application/json')
      outgoing.end(JSON.stringify(lied))
    } catch (error) {
      outgoing.statusCode = 502
      outgoing.end(String(error))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${port}`,
    lie: (method) => {
      lying = method
    },
    methods: () => seen,
    lied: () => liedOn,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}
