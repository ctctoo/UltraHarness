/**
 * Issue collector for self-evolution. Folds sampled runtime signals into a
 * de-duplicated queue for the model to inspect and decide on. Pure logic with
 * no Cordis runtime dependency, so it is directly unit-testable.
 * @module dsh-self-evolving/issues
 */

import { EvolveIssueId, EvolveRunId } from './types.ts'
import type { EvolveIssue } from './types.ts'

/**
 * Issue collector. Folds sampled runtime signals into a de-duplicated queue for
 * the model to inspect and decide on.
 */
export class EvolveIssuesService {
  private readonly issues = new Map<EvolveIssue['id'], EvolveIssue>()

  /** List all unresolved issues, most recent first. */
  list(): EvolveIssue[] {
    return [...this.issues.values()]
      .filter(issue => issue.resolvedBy === undefined)
      .sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime())
  }

  /**
   * Append or de-duplicate one observation. A matching signature (kind +
   * normalized message) bumps `occurrences`/`lastSeen` instead of adding a row.
   * @param observation - the sampled issue.
   * @param now - optional clock override for deterministic `firstSeen`/`lastSeen` in tests.
   * @returns the stored issue id.
   */
  observe(
    observation: Omit<EvolveIssue, 'id' | 'firstSeen' | 'lastSeen' | 'occurrences'>,
    now: () => Date = () => new Date(),
  ): EvolveIssue['id'] {
    const signature = `${observation.kind}\u0000${observation.message.trim()}`
    for (const issue of this.issues.values()) {
      if (issue.resolvedBy !== undefined) continue
      if (`${issue.kind}\u0000${issue.message.trim()}` === signature) {
        issue.occurrences += 1
        issue.lastSeen = now()
        return issue.id
      }
    }
    const id = EvolveIssueId(`iss-${this.issues.size + 1}`)
    const timestamp = now()
    this.issues.set(id, {
      id,
      kind: observation.kind,
      source: observation.source,
      message: observation.message,
      ...(observation.target === undefined ? {} : { target: observation.target }),
      occurrences: 1,
      firstSeen: timestamp,
      lastSeen: timestamp,
    })
    return id
  }

  /** Mark an issue resolved by a committed run. */
  resolve(id: EvolveIssue['id'], runId: EvolveRunId): void {
    const issue = this.issues.get(id)
    if (issue !== undefined) issue.resolvedBy = runId
  }
}
