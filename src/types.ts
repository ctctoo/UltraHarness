/**
 * Domain types for the self-evolving plugin: Agent modifies its OWN on-disk
 * plugin source (persistent, git-committable) and hot-reloads the change into
 * the current process so the new implementation takes effect immediately.
 * @module dsh-self-evolving/types
 */

/** Opaque brand for an evolution-candidate issue id. */
export type EvolveIssueId = string & { readonly __evolveIssueId: unique symbol }
/** Opaque brand for an evolution-run id. */
export type EvolveRunId = string & { readonly __evolveRunId: unique symbol }

/**
 * Mint an evolution issue id. Opaque, session-local, never reused.
 * @param id - opaque minted issue identifier.
 * @returns the branded issue identifier.
 */
export function EvolveIssueId(id: string): EvolveIssueId {
  return id as EvolveIssueId
}

/**
 * Mint an evolution run id. Opaque, session-local, never reused.
 * @param id - opaque minted run identifier.
 * @returns the branded run identifier.
 */
export function EvolveRunId(id: string): EvolveRunId {
  return id as EvolveRunId
}

/** The heterogeneous sources an {@link EvolveIssue} can originate from. */
export type EvolveIssueKind = 'error' | 'perf' | 'feedback' | 'guard' | 'timeout'

/** One evolution candidate: a folded, de-duplicated problem worth considering. */
export interface EvolveIssue {
  /** Stable, session-local identity. */
  id: EvolveIssueId
  /** Which class of problem this is. */
  kind: EvolveIssueKind
  /** The originating runtime channel, with a log reference for audit. */
  source: { kind: 'session-event' | 'feedback' | 'tool-result' | 'guard'; ref: string }
  /** A human/LLM-readable error or performance summary. */
  message: string
  /**
   * Optional pointer to the source file that owns the failure. Resolved via
   * `ctx.loader.entries()` when the file belongs to the loaded config tree, or
   * via direct filesystem path for plain source under the allowed roots.
   */
  target?: {
    /** Absolute path to the on-disk source file that owns the failure. */
    file: string
    /** The loader entry id that imports this file, when it is a loaded plugin. */
    loaderId?: string
  }
  /** De-duplicated occurrence count (the same signature seen N times). */
  occurrences: number
  /** First and last time this signature was observed. */
  firstSeen: Date
  lastSeen: Date
  /** The {@link EvolveRunId} that resolved it, once one commits. */
  resolvedBy?: EvolveRunId
}

/** The deployment-controlled safety rails for one session's evolution. */
export interface EvolvePolicy {
  /**
   * Absolute directory roots whose source files may be modified. Empty list
   * disables evolution (fail closed). Every file write is checked against
   * these roots before any mutation.
   */
  allowedRoots: readonly string[]
  /**
   * Loader entry ids that may be hot-replaced. Only these plugins' on-disk
   * implementations may be rewritten and reloaded; entries not listed are
   * never touched. Empty list disables evolution.
   */
  allowedPlugins: readonly string[]
  /** Cap on runs per UTC day (anti run-away). */
  maxRunsPerDay: number
  /** Consecutive failed runs before evolution pauses and alarms. */
  consecutiveFailLimit: number
  /** When a run must await human approval. */
  requireApproval: 'never' | 'host-change' | 'always'
  /** Ordered smoke-verification tool names that must all pass before commit. */
  verifySteps: readonly string[]
}

/** The lifecycle of one evolution attempt. */
export type EvolveRunStatus =
  | 'pending'      // decision made; awaiting throttle/approval
  | 'editing'      // writing the corrected source to disk (ctx.fs.writeText)
  | 'verifying'    // source written; tests/verify steps run in the sandbox
  | 'reloading'    // verification passed; hot-reload into the running process
  | 'verified'     // reloaded and smoke-checked; committed (git) and live
  | 'failed'       // write/verify/reload failed; disk restored to prior content
  | 'rejected'     // human approval declined
  | 'cancelled'    // throttled or aborted before any mutation
  | 'rolled-back'  // runtime monitoring regressed; reverted on disk + reloaded prior

/** One evolution attempt, immutable except for its {@link EvolveRunStatus}. */
export interface EvolveRun {
  /** Stable, session-local identity. */
  id: EvolveRunId
  /** The loader entry / plugin being evolved. */
  pluginId: string
  /** The issue(s) this run addresses. */
  issueIds: readonly EvolveIssueId[]
  /** Absolute path of the source file being rewritten. */
  file: string
  /** The full original source before this run (the rollback content). */
  priorSource: string
  /** The new source written this run. */
  newSource?: string
  /** Current lifecycle status. */
  status: EvolveRunStatus
  /** When the run transitioned to {@link EvolveRunStatus}. */
  updatedAt: Date
  /** A stable, machine-checkable failure/rollback note. */
  note?: string
}
