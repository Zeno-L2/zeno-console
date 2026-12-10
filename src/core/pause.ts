/**
 * Pause state as Settlement applies it. A scope's flag stays set after
 * its end height, so no view reads the raw flag: a scope is in force
 * only while its flag is set and the frontier is below its end.
 */

export type PausePhase =
  /** In force; it lapses at `until`. */
  | { kind: 'paused'; until: number }
  /** The scope cannot be set again before `until`. */
  | { kind: 'cooldown'; until: number }
  /** Ended, on a network whose cooldown the console does not know. */
  | { kind: 'ended'; at: number }
  | { kind: 'active' }

/** True while the flag is set and the frontier is below its end. */
export function inForce(paused: boolean, endHeight: number, frontierHeight: number): boolean {
  return paused && frontierHeight < endHeight
}

export function phaseOf(
  paused: boolean,
  endHeight: number,
  frontierHeight: number,
  cooldown: number | null
): PausePhase {
  if (inForce(paused, endHeight, frontierHeight)) return { kind: 'paused', until: endHeight }
  if (endHeight === 0) return { kind: 'active' }
  if (cooldown === null) return { kind: 'ended', at: endHeight }
  if (frontierHeight < endHeight + cooldown) return { kind: 'cooldown', until: endHeight + cooldown }
  return { kind: 'active' }
}

/** A domain's phase under its own scope and the global one. */
export function domainPhase(global: PausePhase, own: PausePhase): PausePhase {
  const both = [global, own]
  for (const kind of ['paused', 'cooldown'] as const) {
    const hits = both.filter((p): p is Extract<PausePhase, { kind: typeof kind }> => p.kind === kind)
    if (hits.length > 0) return { kind, until: Math.max(...hits.map((p) => p.until)) }
  }
  return own
}
