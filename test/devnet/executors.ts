import { spawnSync } from 'node:child_process'

/** The devnet's executor containers, in Compose project zeno-devnet. */
export const EXECUTORS = ['zeno-devnet-executor-1', 'zeno-devnet-executor-b-1'] as const

const PROJECT = 'zeno-devnet'

/**
 * Runs docker with `args`; gives its output and throws on a non-zero
 * exit.
 */
type Docker = (args: string[]) => string

/**
 * The docker CLI. It gives stdout then stderr, because an executor
 * logs to stderr.
 */
const cli: Docker = (args) => {
  const run = spawnSync('docker', args, { encoding: 'utf8' })
  if (run.error) throw run.error
  if (run.status !== 0) throw new Error(`docker ${args.join(' ')} exited ${run.status}: ${run.stderr.trim()}`)
  return run.stdout + run.stderr
}

/**
 * The Compose project and running state of `name`, or null when no
 * such container exists.
 */
function inspect(name: string, docker: Docker): { project: string; running: boolean } | null {
  let out: string
  try {
    out = docker(['inspect', '-f', '{{index .Config.Labels "com.docker.compose.project"}} {{.State.Running}}', name])
  } catch {
    return null
  }
  const [project = '', running = ''] = out.trim().split(' ')
  return { project, running: running === 'true' }
}

function refuseOtherProject(name: string, project: string): never {
  throw new Error(`${name} belongs to Compose project ${project || '(none)'}, not ${PROJECT}, so the suite stops and starts no executor.`)
}

/**
 * Stops each of EXECUTORS that exists, runs, and belongs to project
 * zeno-devnet. Returns the names it stopped.
 */
export function stopExecutors(docker: Docker = cli): string[] {
  const running: string[] = []
  // Every name is checked before the first stop.
  for (const name of EXECUTORS) {
    const state = inspect(name, docker)
    if (state === null) continue
    if (state.project !== PROJECT) refuseOtherProject(name, state.project)
    if (state.running) running.push(name)
  }
  for (const name of running) docker(['stop', name])
  return running
}

/**
 * Starts exactly `names`, each checked again as project zeno-devnet.
 */
export function startExecutors(names: string[], docker: Docker = cli): void {
  for (const name of names) {
    if (!(EXECUTORS as readonly string[]).includes(name)) {
      throw new Error(`${name} is not a devnet executor, so the suite does not start it.`)
    }
  }
  for (const name of names) {
    const state = inspect(name, docker)
    if (state === null) throw new Error(`${name} does not exist, so the suite cannot start it.`)
    if (state.project !== PROJECT) refuseOtherProject(name, state.project)
  }
  for (const name of names) docker(['start', name])
}

/** Running, restart count, and the log since `since` (RFC 3339). */
export function executorHealth(name: string, since: string, docker: Docker = cli): { running: boolean; restarts: number; log: string } {
  const [running = '', restarts = ''] = docker(['inspect', '-f', '{{.State.Running}} {{.RestartCount}}', name]).trim().split(' ')
  return { running: running === 'true', restarts: Number(restarts), log: docker(['logs', '--since', since, name]) }
}
