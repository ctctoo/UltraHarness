/**
 * Deployment policy + throttle for self-evolution. Pure logic with no Cordis
 * runtime dependency, so it is directly unit-testable.
 * @module dsh-self-evolving/policy
 */

import type { EvolvePolicy } from './types.ts'

/** Throttle bookkeeping: per-day run counts and consecutive failures. */
interface ThrottleState {
  runsOnDay: Map<string, number> // 'YYYY-MM-DD' (UTC) -> count
  consecutiveFailures: number
  paused: boolean
  pauseNote?: string
}

/**
 * Policy + throttle service. `evolvePolicy` carries the resolved deployment
 * rails; the throttle lives here so every verb shares one gate.
 */
export class EvolvePolicyService {
  private readonly state: ThrottleState = { runsOnDay: new Map(), consecutiveFailures: 0, paused: false }
  private readonly policy: EvolvePolicy

  /** Construct with the resolved deployment policy. */
  constructor(policy: EvolvePolicy) {
    // Assigned explicitly (not a parameter property) so the class is runnable
    // under Node's strip-only TypeScript mode in unit tests.
    this.policy = policy
  }

  /** The resolved deployment policy, exposed for read-only reporting. */
  get rails(): EvolvePolicy {
    return this.policy
  }

  /** Whether a file path lies inside an allowed root (canonical containment). */
  allowsFile(file: string): boolean {
    const normalized = file.replace(/\\/g, '/')
    return this.policy.allowedRoots.some(root =>
      normalized === root.replace(/\\/g, '/').replace(/\/+$/, '')
      || normalized.startsWith(root.replace(/\\/g, '/').replace(/\/+$/, '') + '/'),
    )
  }

  /** Whether a loader entry id may be hot-replaced (fail closed on empty whitelist). */
  allowsPlugin(id: string): boolean {
    return this.policy.allowedPlugins.includes(id)
  }

  /**
   * Whether a new run may start right now. Refuses when paused, over the daily
   * cap, or when the target file/plugin is not allowed.
   * @param file - the source file to be rewritten.
   * @param loaderId - the loader entry to hot-replace.
   * @returns a machine-checkable refusal reason, or undefined to allow.
   */
  gate(file: string, loaderId: string | undefined): string | undefined {
    if (!this.allowsFile(file)) return `file ${file} is outside allowedRoots`
    if (loaderId !== undefined && !this.allowsPlugin(loaderId)) {
      return `loader entry ${loaderId} is not in allowedPlugins`
    }
    if (this.state.paused) return this.state.pauseNote ?? 'evolution paused after consecutive failures'
    const day = this.utcDay(new Date())
    if ((this.state.runsOnDay.get(day) ?? 0) >= this.policy.maxRunsPerDay) {
      return `daily evolution cap (${this.policy.maxRunsPerDay}) reached`
    }
    return undefined
  }

  /** Record one attempted run on a day (throttle accounting). */
  recordAttempt(): void {
    const day = this.utcDay(new Date())
    this.state.runsOnDay.set(day, (this.state.runsOnDay.get(day) ?? 0) + 1)
  }

  /** Record the outcome of a finished run to drive the pause circuit-breaker. */
  recordOutcome(succeeded: boolean): void {
    this.state.consecutiveFailures = succeeded ? 0 : this.state.consecutiveFailures + 1
    if (!succeeded && this.state.consecutiveFailures >= this.policy.consecutiveFailLimit) {
      this.state.paused = true
      this.state.pauseNote = `evolution paused after ${this.policy.consecutiveFailLimit} consecutive failures`
    }
  }

  /** The ordered smoke-verification tool names. */
  get verifySteps(): readonly string[] {
    return this.policy.verifySteps
  }

  private utcDay(date: Date): string {
    return date.toISOString().slice(0, 10)
  }
}
