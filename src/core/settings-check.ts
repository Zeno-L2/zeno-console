/** A URL's parts, or null when `value` is not a string that parses. */
function parse(value: unknown): URL | null {
  if (typeof value !== 'string') return null
  try {
    return new URL(value)
  } catch {
    return null
  }
}

/** A node URL the console connects to: ws or wss. */
export function isNodeUrl(value: unknown): value is string {
  const url = parse(value)
  return url !== null && (url.protocol === 'ws:' || url.protocol === 'wss:')
}

/** A gateway URL: http, https, ws or wss. */
export function isGatewayUrl(value: unknown): value is string {
  const url = parse(value)
  return url !== null && ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)
}

/** Where zeno-exec serve listens: http on a loopback host. */
export function isRunnerUrl(value: unknown): value is string {
  const url = parse(value)
  return (
    url !== null &&
    url.protocol === 'http:' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    url.username === '' &&
    url.password === ''
  )
}

/** A domain id: a whole number from 0 to 2^32 - 1. */
export function isDomainId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff
}
