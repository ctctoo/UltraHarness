import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EvolvePolicyService } from './policy.ts'
import type { EvolvePolicy } from './types.ts'

function policy(partial: Partial<EvolvePolicy> = {}): EvolvePolicy {
  return {
    allowedRoots: ['/repo/agent'],
    allowedPlugins: ['agent-main'],
    maxRunsPerDay: 1,
    consecutiveFailLimit: 3,
    requireApproval: 'host-change',
    verifySteps: [],
    ...partial,
  }
}

describe('EvolvePolicyService.allowsFile', () => {
  it('accepts a file directly inside an allowed root', () => {
    const svc = new EvolvePolicyService(policy({ allowedRoots: ['/repo/agent'] }))
    assert.equal(svc.allowsFile('/repo/agent/index.ts'), true)
  })

  it('accepts a file in a nested directory under an allowed root', () => {
    const svc = new EvolvePolicyService(policy({ allowedRoots: ['/repo/agent'] }))
    assert.equal(svc.allowsFile('/repo/agent/src/core/index.ts'), true)
  })

  it('rejects a sibling file outside the allowed root', () => {
    const svc = new EvolvePolicyService(policy({ allowedRoots: ['/repo/agent'] }))
    assert.equal(svc.allowsFile('/repo/agent-core/index.ts'), false)
  })

  it('rejects a file under a different root', () => {
    const svc = new EvolvePolicyService(policy({ allowedRoots: ['/repo/agent'] }))
    assert.equal(svc.allowsFile('/etc/passwd'), false)
  })

  it('fail-closes when allowedRoots is empty', () => {
    const svc = new EvolvePolicyService(policy({ allowedRoots: [] }))
    assert.equal(svc.allowsFile('/repo/agent/index.ts'), false)
  })

  it('normalizes Windows backslash paths', () => {
    const svc = new EvolvePolicyService(policy({ allowedRoots: ['C:\\repo\\agent'] }))
    assert.equal(svc.allowsFile('C:\\repo\\agent\\src\\index.ts'), true)
  })
})

describe('EvolvePolicyService.allowsPlugin', () => {
  it('accepts a whitelisted plugin', () => {
    const svc = new EvolvePolicyService(policy({ allowedPlugins: ['agent-main', 'tool-x'] }))
    assert.equal(svc.allowsPlugin('agent-main'), true)
  })

  it('rejects a non-whitelisted plugin', () => {
    const svc = new EvolvePolicyService(policy({ allowedPlugins: ['agent-main'] }))
    assert.equal(svc.allowsPlugin('other'), false)
  })

  it('fail-closes when allowedPlugins is empty', () => {
    const svc = new EvolvePolicyService(policy({ allowedPlugins: [] }))
    assert.equal(svc.allowsPlugin('agent-main'), false)
  })
})

describe('EvolvePolicyService.gate / daily cap', () => {
  it('allows the first run', () => {
    const svc = new EvolvePolicyService(policy({ maxRunsPerDay: 1 }))
    assert.equal(svc.gate('/repo/agent/index.ts', 'agent-main'), undefined)
  })

  it('refuses once the daily cap is reached', () => {
    const svc = new EvolvePolicyService(policy({ maxRunsPerDay: 1 }))
    svc.recordAttempt()
    const reason = svc.gate('/repo/agent/index.ts', 'agent-main')
    assert.match(reason ?? '', /daily evolution cap/)
  })

  it('refuses a non-whitelisted loader entry before counting the day', () => {
    const svc = new EvolvePolicyService(policy())
    assert.match(svc.gate('/repo/agent/index.ts', 'evil') ?? '', /not in allowedPlugins/)
  })

  it('refuses a file outside allowedRoots', () => {
    const svc = new EvolvePolicyService(policy())
    assert.match(svc.gate('/etc/passwd', 'agent-main') ?? '', /outside allowedRoots/)
  })
})

describe('EvolvePolicyService circuit breaker', () => {
  it('pauses after the configured consecutive failures', () => {
    const svc = new EvolvePolicyService(policy({ consecutiveFailLimit: 3 }))
    svc.recordOutcome(false)
    svc.recordOutcome(false)
    assert.equal(svc.gate('/repo/agent/index.ts', 'agent-main'), undefined)
    svc.recordOutcome(false)
    assert.match(svc.gate('/repo/agent/index.ts', 'agent-main') ?? '', /paused/)
  })

  it('resets the failure streak on a success', () => {
    const svc = new EvolvePolicyService(policy({ consecutiveFailLimit: 3 }))
    svc.recordOutcome(false)
    svc.recordOutcome(false)
    svc.recordOutcome(true)
    svc.recordOutcome(false)
    assert.equal(svc.gate('/repo/agent/index.ts', 'agent-main'), undefined)
  })
})
