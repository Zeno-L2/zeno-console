import { describe, expect, it } from 'vitest'
import { until } from './waits'

describe('until', () => {
  it('names the last error in the timeout text when it retries errors', async () => {
    const read = async (): Promise<string | undefined> => {
      throw new Error('boom')
    }
    const error = await until('the value', 0, read, { retryErrors: true, intervalMs: 1 }).catch((e: Error) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('timed out')
    expect((error as Error).message).toContain('boom')
  })

  it('fails at once with the read\'s own error when it does not retry errors', async () => {
    const boom = new Error('boom')
    let reads = 0
    const read = async (): Promise<string | undefined> => {
      reads++
      throw boom
    }
    await expect(until('the value', 60_000, read)).rejects.toBe(boom)
    expect(reads).toBe(1)
  })

  it('gives the first value the read returns', async () => {
    let reads = 0
    const read = async () => (++reads === 3 ? 'ready' : undefined)
    expect(await until('the value', 60_000, read, { intervalMs: 1 })).toBe('ready')
    expect(reads).toBe(3)
  })
})
