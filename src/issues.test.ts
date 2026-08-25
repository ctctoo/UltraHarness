import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EvolveIssuesService } from './issues.ts'
import { EvolveRunId } from './types.ts'

function obs(message: string, kind: 'error' | 'feedback' = 'error') {
  return { kind, source: { kind: 'tool-result' as const, ref: 'tools/post-execute' }, message }
}

describe('EvolveIssuesService.observe / de-duplication', () => {
  it('mints a new issue for a first observation', () => {
    const svc = new EvolveIssuesService()
    const id = svc.observe(obs('boom'))
    assert.ok(String(id).startsWith('iss-'))
    assert.equal(svc.list().length, 1)
    assert.equal(svc.list()[0]!.occurrences, 1)
  })

  it('bumps occurrences for an identical signature instead of adding a row', () => {
    const svc = new EvolveIssuesService()
    const id = svc.observe(obs('boom'))
    svc.observe(obs('boom'))
    assert.equal(svc.list().length, 1)
    assert.equal(svc.list()[0]!.occurrences, 2)
    assert.equal(svc.list()[0]!.id, id)
  })

  it('treats different kinds as distinct signatures', () => {
    const svc = new EvolveIssuesService()
    svc.observe(obs('boom', 'error'))
    svc.observe(obs('boom', 'feedback'))
    assert.equal(svc.list().length, 2)
  })

  it('trims trailing whitespace when building the signature', () => {
    const svc = new EvolveIssuesService()
    svc.observe(obs('boom'))
    svc.observe(obs('  boom  '))
    assert.equal(svc.list().length, 1)
    assert.equal(svc.list()[0]!.occurrences, 2)
  })

  it('does not de-duplicate against a resolved issue', () => {
    const svc = new EvolveIssuesService()
    const id = svc.observe(obs('boom'))
    svc.resolve(id, EvolveRunId('run-1'))
    svc.observe(obs('boom'))
    assert.equal(svc.list().length, 1) // the old one is filtered out
  })
})

describe('EvolveIssuesService.resolve / list', () => {
  it('hides a resolved issue from list()', () => {
    const svc = new EvolveIssuesService()
    const id = svc.observe(obs('boom'))
    svc.resolve(id, EvolveRunId('run-1'))
    assert.equal(svc.list().length, 0)
  })

  it('sorts unresolved issues by lastSeen descending', () => {
    const svc = new EvolveIssuesService()
    const base = new Date('2026-01-01T00:00:00Z')
    svc.observe(obs('old'), () => new Date(base.getTime() + 1000))
    svc.observe(obs('new'), () => new Date(base.getTime() + 2000))
    const ids = svc.list().map(i => i.message)
    assert.deepEqual(ids, ['new', 'old'])
  })
})
