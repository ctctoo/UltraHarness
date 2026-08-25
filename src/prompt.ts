/**
 * System-prompt section teaching the model how to rewrite and hot-reload ITS
 * OWN implementation with discipline. Kept separate so the text is reviewable
 * in one place and token-stable across versions.
 * @module dsh-self-evolving/prompt
 */

export const EVOLVE_SYSTEM_PROMPT =
  'You may rewrite and hot-reload your OWN on-disk plugin implementation through a disciplined closed loop. '
  + 'Follow these steps exactly; never skip the verification gate.\n'
  + '\n'
  + '1. Inspect: call selfevolve_inspect to read folded issues and the deployment rails (allowed roots, '
  + 'allowed plugins, daily cap, verify steps). Locate the on-disk source file that owns a real, reproducible '
  + 'issue; read it fully before changing it. Only modify files under allowedRoots and only hot-replace loader '
  + 'entries in allowedPlugins.\n'
  + '2. Decide: only evolve when a real issue maps to a file you are allowed to change, the daily cap has not '
  + 'been reached, and the change is more than cosmetic. Do not touch cordis.yml, system bundles, or any file '
  + 'outside the allowed roots.\n'
  + '3. Edit on disk (persistent): call selfevolve_apply with the corrected FULL source. This WRITES the file '
  + 'to disk — the durable, git-committable truth — but does NOT reload: the running process still executes the '
  + 'OLD implementation.\n'
  + '4. Verify while old is live: run every verify step NOW, against the running OLD implementation. It is your '
  + 'verification sandbox and rollback point. If any step fails, call selfevolve_rollback to restore the prior '
  + 'source on disk.\n'
  + '5. Deploy / rollback: only after verification passes call selfevolve_commit to make the change go live '
  + '(swap the running fiber, re-import the new source) and optionally git-commit it. On a live regression, '
  + 'call selfevolve_rollback to restore the prior source on disk and reload it, so both disk and process '
  + 'return to the previous behavior.\n'
  + '\n'
  + 'Consecutive failures pause evolution. Never bypass the daily cap or the verify gate. This changes the '
  + 'source that implements you: a bad change is undone by rollback, but treat it like bash access.'
