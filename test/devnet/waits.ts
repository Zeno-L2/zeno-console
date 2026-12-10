export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Polls `read` until it gives a value, for at most `timeoutMs`. With
 * `retryErrors`, a throw counts as no value and the last error's
 * message ends the timeout text; without it, a throw fails at once.
 */
export async function until<T>(
  what: string,
  timeoutMs: number,
  read: () => Promise<T | undefined | false>,
  options: { retryErrors?: boolean; intervalMs?: number } = {}
): Promise<T> {
  const { retryErrors = false, intervalMs = 2000 } = options
  const deadline = Date.now() + timeoutMs
  let last: unknown = null
  for (;;) {
    try {
      const value = await read()
      if (value) return value
    } catch (error) {
      if (!retryErrors) throw error
      last = error
    }
    if (Date.now() > deadline) {
      const cause = last === null ? '' : `; last error: ${messageOf(last)}`
      throw new Error(`timed out waiting for ${what}${cause}`)
    }
    await sleep(intervalMs)
  }
}
