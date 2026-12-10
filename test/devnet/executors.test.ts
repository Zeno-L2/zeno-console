import { describe, expect, it } from 'vitest'
import { EXECUTORS, executorHealth, startExecutors, stopExecutors } from './executors'

const [ONE, B] = EXECUTORS

/**
 * A fake docker over `containers`, by name: its Compose project and
 * whether it runs. A missing name fails its inspect. Every call is
 * recorded.
 */
function fakeDocker(containers: Record<string, { project: string; running: boolean; restarts?: number; log?: string }>) {
  const calls: string[][] = []
  const docker = (args: string[]) => {
    calls.push(args)
    const name = args[args.length - 1]
    const container = containers[name]
    if (!container) throw new Error(`Error: No such object: ${name}`)
    switch (args[0]) {
      case 'inspect':
        return args[2].includes('RestartCount')
          ? `${container.running} ${container.restarts ?? 0}\n`
          : `${container.project} ${container.running}\n`
      case 'stop':
        container.running = false
        return `${name}\n`
      case 'start':
        container.running = true
        return `${name}\n`
      case 'logs':
        return container.log ?? ''
      default:
        throw new Error(`unexpected docker ${args.join(' ')}`)
    }
  }
  return { docker, calls }
}

const verbs = (calls: string[][], verb: string) => calls.filter((c) => c[0] === verb).map((c) => c[c.length - 1])
const allCalls: string[][] = []

describe('stopExecutors', () => {
  it('stops only the running executor of project zeno-devnet and returns it', () => {
    const { docker, calls } = fakeDocker({ [ONE]: { project: 'zeno-devnet', running: true }, [B]: { project: 'zeno-devnet', running: false } })
    expect(stopExecutors(docker)).toEqual([ONE])
    expect(verbs(calls, 'stop')).toEqual([ONE])
    allCalls.push(...calls)
  })

  it('skips an executor container that does not exist', () => {
    const { docker, calls } = fakeDocker({ [ONE]: { project: 'zeno-devnet', running: true } })
    expect(stopExecutors(docker)).toEqual([ONE])
    expect(verbs(calls, 'stop')).toEqual([ONE])
    allCalls.push(...calls)
  })

  it('stops nothing when a container of that name belongs to another project', () => {
    const { docker, calls } = fakeDocker({ [ONE]: { project: 'zeno-devnet', running: true }, [B]: { project: 'other', running: true } })
    expect(() => stopExecutors(docker)).toThrow(/belongs to Compose project other/)
    expect(verbs(calls, 'stop')).toEqual([])
    allCalls.push(...calls)
  })
})

describe('startExecutors', () => {
  it('starts exactly the names it is given', () => {
    const { docker, calls } = fakeDocker({ [ONE]: { project: 'zeno-devnet', running: false }, [B]: { project: 'zeno-devnet', running: false } })
    startExecutors([ONE], docker)
    expect(verbs(calls, 'start')).toEqual([ONE])
    allCalls.push(...calls)
  })

  it('starts nothing when a named container belongs to another project', () => {
    const { docker, calls } = fakeDocker({ [ONE]: { project: 'other', running: false } })
    expect(() => startExecutors([ONE], docker)).toThrow(/belongs to Compose project other/)
    expect(verbs(calls, 'start')).toEqual([])
    allCalls.push(...calls)
  })

  it('refuses a name that is not a devnet executor', () => {
    const { docker, calls } = fakeDocker({ 'zenonhub-db': { project: 'zeno-devnet', running: false } })
    expect(() => startExecutors(['zenonhub-db'], docker)).toThrow(/not a devnet executor/)
    expect(calls).toEqual([])
  })
})

describe('executorHealth', () => {
  it('reads whether it runs, its restart count and its log since a time', () => {
    const { docker, calls } = fakeDocker({ [ONE]: { project: 'zeno-devnet', running: true, restarts: 2, log: 'a line\n' } })
    expect(executorHealth(ONE, '2026-12-17T10:00:00.000Z', docker)).toEqual({ running: true, restarts: 2, log: 'a line\n' })
    expect(calls).toContainEqual(['logs', '--since', '2026-12-17T10:00:00.000Z', ONE])
    allCalls.push(...calls)
  })
})

describe('the docker commands the helpers run', () => {
  it('are only inspect, stop, start and logs', () => {
    expect(allCalls.length).toBeGreaterThan(0)
    expect(new Set(allCalls.map((c) => c[0]))).toEqual(new Set(['inspect', 'stop', 'start', 'logs']))
  })
})
