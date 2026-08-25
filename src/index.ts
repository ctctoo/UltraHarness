/**
 * dsh-self-evolving — the Agent rewrites and hot-reloads ITS OWN on-disk
 * plugin implementation.
 *
 * Core loop: issue collection → decision → edit disk source → verify in
 * sandbox → hot-reload into the running process → git-commit. Every step is
 * gated by the deployment policy (allowed roots/plugins, daily cap, approval
 * level, verify steps). Rollback restores the prior source on disk and
 * reloads it, so a bad change is undone both on disk and in the live process.
 *
 * "Modify own implementation, both on disk and live": the on-disk source is
 * the durable, git-committable truth; `ctx.loader.update(id, { name })` forces
 * a re-import + fiber replacement so the change takes effect in the CURRENT
 * process without a restart.
 * @module dsh-self-evolving
 */

import type { Context, Plugin } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-session'
// Side-effect type imports: load the module-augmented `Context` service faces
// (`fs`, `shell`, `loader`) that dsh-fs / dsh-shell / cordis-plugin-loader
// declare via `declare module '@deepseek-ai/cordis'`. Without these the
// injected services are untyped.
import '@deepseek-ai/dsh-fs'
import '@deepseek-ai/dsh-shell'
import '@deepseek-ai/cordis-plugin-loader'
import { EVOLVE_SYSTEM_PROMPT } from './prompt.ts'
import type { EvolveRun } from './types.ts'

export const name = 'self-evolving'
export const inject = ['fs', 'shell', 'loader', 'tools', 'systemPrompt']

/** Deployment-controlled safety rails (all fields required; no hidden defaults). */
export interface Config {
  /** Absolute directory roots whose source files may be modified; empty disables. */
  allowedRoots: string[]
  /** Loader entry ids that may be hot-replaced; empty disables. */
  allowedPlugins: string[]
  /** Cap on runs per UTC day. */
  maxRunsPerDay: number
  /** Consecutive-failure pause threshold. */
  consecutiveFailLimit: number
  /** When a run awaits human approval. */
  requireApproval: 'never' | 'host-change' | 'always'
  /** Ordered tool names that must all pass before the live reload + commit. */
  verifySteps: string[]
}

import { EvolvePolicyService } from './policy.ts'
import { EvolveIssuesService } from './issues.ts'
import type { EvolvePolicy } from './types.ts'
import { EvolveIssueId, EvolveRunId } from './types.ts'
export type { EvolvePolicy, EvolveIssue, EvolveRun, EvolveRunStatus, EvolveIssueId, EvolveRunId, EvolveIssueKind } from './types.ts'

/**
 * Evolution run state machine. Each run rewrites one on-disk source file and
 * hot-reloads it into the current process:
 *
 *   editing → verifying → reloading → verified(committed + live)
 *   any failure → restore priorSource on disk + reload it → rolled-back/failed
 *
 * Dependencies are wired explicitly (plain classes, not Cordis Service
 * subclasses) so the standalone scaffold runs without Cordis DI setup.
 */
export class EvolveRunsService {
  private readonly runs = new Map<EvolveRun['id'], EvolveRun>()

  /**
   * Construct with the dependencies wired explicitly.
   * @param fs - the filesystem service (write/read the on-disk source).
   * @param shell - the shell executor (run git commit; optional).
   * @param loader - the plugin loader (re-import + replace fiber on reload).
   * @param policy - the resolved policy + throttle.
   * @param issues - the issue collector to mark resolved.
   */
  constructor(
    private readonly fs: Context['fs'],
    private readonly shell: Context['shell'],
    private readonly loader: Context['loader'],
    private readonly registry: Context['registry'],
    private readonly policy: EvolvePolicyService,
    private readonly issues: EvolveIssuesService,
  ) {}

  /** List runs, newest first. */
  list(): EvolveRun[] {
    return [...this.runs.values()].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
  }

  /**
   * Begin a run: gate the throttle, read and snapshot the current on-disk
   * source as the rollback content, and enter `editing`.
   * @param file - absolute path of the source file to rewrite.
   * @param pluginId - loader entry id to hot-replace (or the plugin label).
   * @param loaderId - the exact loader entry id, when the file is a loaded plugin.
   * @param issueIds - the issues this run addresses.
   * @returns the run, or a machine-checkable refusal.
   */
  async begin(
    file: string,
    pluginId: string,
    loaderId: string | undefined,
    issueIds: string[],
  ): Promise<{ ok: true; run: EvolveRun } | { ok: false; reason: string }> {
    const gate = this.policy.gate(file, loaderId)
    if (gate !== undefined) return { ok: false, reason: gate }
    let prior: string
    try {
      const target = await this.fs.resolve(file)
      prior = await this.fs.readText(target)
    } catch (error) {
      return { ok: false, reason: `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}` }
    }
    this.policy.recordAttempt()
    const run: EvolveRun = {
      id: EvolveRunId(`run-${this.runs.size + 1}`),
      pluginId,
      issueIds: issueIds.map(id => EvolveIssueId(id)),
      file,
      priorSource: prior,
      status: 'editing',
      updatedAt: new Date(),
    }
    this.runs.set(run.id, run)
    return { ok: true, run }
  }

  /**
   * Write the corrected source to disk (the durable, persistent change) and
   * advance to `verifying`. Nothing is reloaded or committed yet.
   * @param runId - the pending run.
   * @param newSource - the corrected implementation.
   */
  async edit(runId: EvolveRunId, newSource: string): Promise<EvolveRun> {
    const run = this.requireRun(runId)
    if (run.status !== 'editing') throw new Error(`run ${runId} is not in "editing"`)
    try {
      const target = await this.fs.resolve(run.file)
      await this.fs.writeText(target, newSource)
    } catch (error) {
      return this.fail(run, `write failed: ${error instanceof Error ? error.message : String(error)}`, run.priorSource)
    }
    run.newSource = newSource
    run.status = 'verifying'
    run.updatedAt = new Date()
    return run
  }

  /**
   * Hot-reload the rewritten source into the CURRENT process.
   *
   * Implementation truth: plain `ctx.loader.update(id, { name })` does NOT
   * reload when the module specifier is unchanged (entry.update only takes the
   * `replace` path when `name`/`inject`/`group` differ), and a fresh
   * `import()` on the same specifier is served from Node's ESM module cache.
   * So the live swap goes through the same primitive HMR uses:
   *   `ctx.registry.delete(oldCallback)` → `ctx.loader.import(name)` (a fresh
   *   module if the cache was invalidated) → `ctx.registry.plugin(new, config)`.
   * Module-cache invalidation requires the loader's internal `loadCache`
   * (HMR's `--expose-internals`); when that is unavailable, the disk source is
   * written but the live process needs an HMR watcher or a restart to pick it
   * up — the run reports that boundary instead of silently claiming success.
   * @param runId - the run whose verified source should go live.
   * @param loaderId - the loader entry id to replace.
   * @returns the reloaded run.
   */
  async reload(runId: EvolveRunId, loaderId: string): Promise<EvolveRun> {
    const run = this.requireRun(runId)
    if (run.status !== 'verifying' && run.status !== 'reloading') {
      throw new Error(`run ${runId} is not in "verifying"`)
    }
    run.status = 'reloading'
    run.updatedAt = new Date()
    try {
      const swapped = await this.swapFiber(loaderId)
      if (!swapped) {
        // No cache-invalidation handle: disk is updated but the live process
        // has not re-imported. Do NOT mark verified.
        await this.restore(run)
        return this.fail(run, 'no module-cache invalidation available; the change needs HMR or a restart', run.priorSource)
      }
    } catch (error) {
      await this.restore(run)
      return this.fail(run, `reload failed: ${error instanceof Error ? error.message : String(error)}`, run.priorSource)
    }
    run.status = 'verified'
    run.updatedAt = new Date()
    for (const issueId of run.issueIds) this.issues.resolve(issueId, run.id)
    this.policy.recordOutcome(true)
    return run
  }

  /**
   * Commit the change to git (persistence). Uses `ctx.shell.run` with the
   * repository as working directory. A commit failure does NOT undo the live
   * reload; it only reports the git step.
   * @param runId - the verified run.
   * @param workdir - the repository root.
   * @param message - commit message.
   */
  async commit(runId: EvolveRunId, workdir: string, message: string): Promise<EvolveRun> {
    const run = this.requireRun(runId)
    if (run.status !== 'verified') throw new Error(`run ${runId} is not verified; commit requires verified`)
    const rel = run.file.startsWith(workdir.replace(/\\/g, '/') + '/')
      ? run.file.slice(workdir.length + 1)
      : run.file
    try {
      await this.shell.run(this.shell.resolve({ command: `git add -- ${rel}`, workdir }))
      await this.shell.run(this.shell.resolve({ command: `git commit -m ${message}`, workdir }))
    } catch (error) {
      run.note = `git commit failed (live code already reloaded): ${error instanceof Error ? error.message : String(error)}`
    }
    return run
  }

  /**
   * Roll back a failed or regressed run: restore the prior source on disk and
   * swap the live fiber back so both disk and process return to the previous
   * behavior.
   * @param runId - the run to roll back.
   * @param loaderId - the loader entry to replace back.
   */
  async rollback(runId: EvolveRunId, loaderId: string): Promise<EvolveRun> {
    const run = this.requireRun(runId)
    await this.restore(run)
    if (run.status === 'verified') {
      try {
        await this.swapFiber(loaderId)
      } catch (error) {
        run.note = `rollback reload failed: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    this.policy.recordOutcome(false)
    run.status = run.status === 'verified' ? 'rolled-back' : 'failed'
    run.note ??= 'restored prior source on disk'
    run.updatedAt = new Date()
    return run
  }

  /**
   * Swap the live fiber for a loader entry to the on-disk module. Re-imports
   * the entry's `name`, removes the old callback from the registry (disposing
   * its fibers), and mounts the new callback with the entry's config. Returns
   * false when the loader has no internal load-cache handle to invalidate, in
   * which case the fresh import is not guaranteed and callers must not claim a
   * live reload.
   * @param loaderId - the loader entry id whose fiber should be swapped.
   * @returns true when the swap ran; false when cache invalidation is absent.
   */
  private async swapFiber(loaderId: string): Promise<boolean> {
    const entry = this.loadEntry(loaderId)
    if (entry === undefined) throw new Error(`no loader entry ${loaderId}`)
    const name = entry.options.name
    if (this.loader.internal === undefined) return false
    // Invalidate the loaded module so the fresh import reads the new source.
    this.invalidateModule(name)
    const raw = await this.loader.import(name)
    const next = this.unwrap(raw) as Plugin
    const prev = this.registryCallbackFor(entry.options.name) as Plugin | undefined
    if (prev !== undefined) this.registry.delete(prev)
    await this.registry.plugin(next, entry.options.config)
    return true
  }

  /** Restore the prior source on disk (never touches the live process). */
  private async restore(run: EvolveRun): Promise<void> {
    try {
      const target = await this.fs.resolve(run.file)
      await this.fs.writeText(target, run.priorSource)
    } catch (error) {
      run.note = `failed to restore disk source: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  /** Find a loader entry by its resolved id. */
  private loadEntry(loaderId: string): { options: { name: string; config?: unknown } } | undefined {
    for (const entry of this.loader.entries()) {
      if (String(entry.id) === loaderId) return entry as unknown as { options: { name: string; config?: unknown } }
    }
    return undefined
  }

  /**
   * Locate the currently registered plugin callback that owns the module
   * `name`. Iterates the registry to find a runtime whose callback came from
   * that module; returns undefined when the plugin is not currently running.
   */
  private registryCallbackFor(name: string): unknown {
    for (const [callback] of this.registry.entries()) {
      const fn = callback as { name?: string }
      if (fn.name === name) return callback
    }
    return undefined
  }

  /**
   * Invalidate a module from the loader's internal load cache so the next
   * `import` reads the updated on-disk source. Uses the same handle HMR relies
   * on; a no-op when the handle is unavailable (callers check `loader.internal`
   * first).
   */
  private invalidateModule(name: string): void {
    const internal = this.loader.internal as
      | { loadCache?: Map<string, unknown>; delete?(url: string): void }
      | undefined
    const url = name.startsWith('.')
      ? new URL(name, this.loader.config.baseUrl ?? 'file:///').href
      : name
    internal?.loadCache?.delete(url)
  }

  /** Normalize an imported module's ESM/CJS default export to the plugin shape. */
  private unwrap(raw: unknown): unknown {
    const mod = raw as { default?: unknown; __esModule?: boolean } | undefined
    if (mod === null || typeof mod !== 'object') return raw
    if (mod.__esModule && mod.default !== undefined) return mod.default
    if (mod.default !== undefined && typeof mod.default === 'function') return mod.default
    return raw
  }

  private requireRun(runId: EvolveRunId): EvolveRun {
    const run = this.runs.get(runId)
    if (run === undefined) throw new Error(`no evolution run ${runId}`)
    return run
  }

  private fail(run: EvolveRun, note: string, restoredSource?: string): EvolveRun {
    this.policy.recordOutcome(false)
    run.status = 'failed'
    run.note = note
    if (restoredSource !== undefined) run.priorSource = restoredSource
    run.updatedAt = new Date()
    return run
  }
}

/**
 * Register the evolution services, issue-sampling listener, system-prompt
 * section, and model-facing `selfevolve_*` tools.
 * @param ctx - registrant context carrying fs, shell, loader, tools, systemPrompt.
 * @param config - resolved deployment policy.
 */
export function apply(ctx: Context, config: Config): void {
  const policy: EvolvePolicy = {
    allowedRoots: config.allowedRoots,
    allowedPlugins: config.allowedPlugins,
    maxRunsPerDay: config.maxRunsPerDay,
    consecutiveFailLimit: config.consecutiveFailLimit,
    requireApproval: config.requireApproval,
    verifySteps: config.verifySteps,
  }
  const policyService = new EvolvePolicyService(policy)
  const issuesService = new EvolveIssuesService()
  const runsService = new EvolveRunsService(ctx.fs, ctx.shell, ctx.loader, ctx.registry, policyService, issuesService)
  ctx.effect(() => ctx.provide('evolvePolicy', policyService))
  ctx.effect(() => ctx.provide('evolveIssues', issuesService))
  ctx.effect(() => ctx.provide('evolveRuns', runsService))

  // Issue sampling: fold tool-result failures into the issue queue so the
  // model can decide on them when idle. `tools/post-execute` is a waterfall,
  // so the listener MUST call `next()` to delegate and never block dispatch.
  ctx.on('tools/post-execute', async (_exec, result, next) => {
    if (result.isError) {
      issuesService.observe({ kind: 'error', source: { kind: 'tool-result', ref: 'tools/post-execute' }, message: result.error.message })
    }
    return next()
  })

  ctx.systemPrompt.section({ name: 'self-evolving', order: 999, text: EVOLVE_SYSTEM_PROMPT })

  ctx.tools.register(defineTool({
    name: 'selfevolve_inspect',
    description:
      'List folded evolution issues and the deployment rails (allowed roots, allowed plugins, daily cap, '
      + 'verify steps). Read this before deciding whether to modify your own implementation. Read-only.',
    parameters: {},
    output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
    execute(): Promise<JsonValue> {
      return Promise.resolve({
        policy: {
          allowedRoots: policyService.rails.allowedRoots,
          allowedPlugins: policyService.rails.allowedPlugins,
          maxRunsPerDay: policyService.rails.maxRunsPerDay,
          requireApproval: policyService.rails.requireApproval,
          verifySteps: policyService.rails.verifySteps,
        },
        issues: issuesService.list().map(i => ({
          id: String(i.id),
          kind: i.kind,
          message: i.message,
          occurrences: i.occurrences,
          target: i.target === undefined ? undefined : { file: i.target.file, ...(i.target.loaderId ? { loaderId: i.target.loaderId } : {}) },
        })),
      } as unknown as JsonValue)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'selfevolve_apply',
    description:
      'Rewrite ONE of your own on-disk source files. Give the absolute file path, the loader entry id, the '
      + 'issues addressed, and the corrected FULL source. This only WRITES the file to disk (persistent, '
      + 'git-committable) — it does NOT reload, so the running process still executes the OLD implementation. '
      + 'You must run every verify step NOW, while the old implementation is still live (it is your verification '
      + 'sandbox and rollback point). Only after verification passes call selfevolve_commit to make the change '
      + 'go live. On any write failure the prior source is restored on disk. Do not modify files outside '
      + 'allowedRoots or entries outside allowedPlugins.',
    parameters: {
      file: { type: 'string', required: true, description: 'Absolute path of the on-disk source file to rewrite.' },
      loaderId: { type: 'string', required: true, description: 'Loader entry id to hot-replace.' },
      pluginId: { type: 'string', required: true, description: 'Short label of the plugin being evolved.' },
      issueIds: { type: 'array', required: true, description: 'Issue ids from selfevolve_inspect this run addresses.', items: { type: 'string' } },
      newSource: { type: 'string', required: true, description: 'The corrected full source of the file.' },
    },
    output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
    async execute(args): Promise<JsonValue> {
      const began = await runsService.begin(args.file, args.pluginId, args.loaderId, args.issueIds)
      if (!began.ok) throw new Error(began.reason)
      const edited = await runsService.edit(began.run.id, args.newSource)
      return {
        runId: String(edited.id),
        status: edited.status,
        file: edited.file,
        note: edited.note,
        next: 'run every verify step against the live OLD implementation, then call selfevolve_commit',
      } as unknown as JsonValue
    },
  }))

  ctx.tools.register(defineTool({
    name: 'selfevolve_commit',
    description:
      'Make a previously selfevolve_applied (and verified) change go live. Swaps the running fiber to the '
      + 'new on-disk source (re-import + replace), then optionally git-commits it. Only call this AFTER every '
      + 'verify step passed against the old implementation. When the process cannot invalidate its ESM module '
      + 'cache (no --expose-internals / HMR), this reports that the disk is updated but the live process needs '
      + 'a restart, and rolls the disk change back. On reload failure it restores the prior source on disk.',
    parameters: {
      runId: { type: 'string', required: true, description: 'Run id returned by selfevolve_apply.' },
      loaderId: { type: 'string', required: true, description: 'Loader entry id to hot-replace.' },
      workdir: { type: 'string', description: 'Git repository root to commit in (omit to skip git commit).' },
      message: { type: 'string', description: 'Git commit message.' },
    },
    output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
    async execute(args): Promise<JsonValue> {
      const reloaded = await runsService.reload(EvolveRunId(args.runId), args.loaderId)
      if (reloaded.status !== 'verified') {
        return { runId: String(reloaded.id), status: reloaded.status, note: reloaded.note } as unknown as JsonValue
      }
      if (args.workdir !== undefined) {
        const committed = await runsService.commit(
          reloaded.id, args.workdir, args.message ?? `self-evolving: ${reloaded.pluginId}`,
        )
        return { runId: String(committed.id), status: committed.status, note: committed.note } as unknown as JsonValue
      }
      return { runId: String(reloaded.id), status: reloaded.status, note: reloaded.note } as unknown as JsonValue
    },
  }))

  ctx.tools.register(defineTool({
    name: 'selfevolve_rollback',
    description:
      'Roll back a failed or regressed evolution run: restore the prior source on disk and hot-reload it so '
      + 'both disk and the current process return to the previous behavior.',
    parameters: {
      runId: { type: 'string', required: true, description: 'Run id to roll back.' },
      loaderId: { type: 'string', required: true, description: 'Loader entry id to replace back.' },
    },
    output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v, null, 2) }] },
    async execute(args): Promise<JsonValue> {
      const run = await runsService.rollback(EvolveRunId(args.runId), args.loaderId)
      return { runId: String(run.id), status: run.status, note: run.note } as unknown as JsonValue
    },
  }))
}

export type * from './types.ts'
