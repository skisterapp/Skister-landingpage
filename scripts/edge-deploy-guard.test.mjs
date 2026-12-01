#!/usr/bin/env node
import assert from 'node:assert/strict'
import { resolveEdgeDeployIntent } from './edge-deploy-guard.mjs'

const base = ['node', 'deploy-edge-function.js']

assert.equal(resolveEdgeDeployIntent([...base], {}).mode, 'sync-only')
assert.equal(resolveEdgeDeployIntent([...base, '--sync-only'], {}).mode, 'sync-only')

const blockedNoApprove = resolveEdgeDeployIntent(
  [...base, '--deploy', '--confirm-production', '--project-ref', 'ayomhapkzckbhgwxenwr'],
  {},
)
assert.equal(blockedNoApprove.allowed, false)

const blockedRef = resolveEdgeDeployIntent(
  [...base, '--deploy', '--confirm-production', '--project-ref', 'wrong'],
  { SKISTER_EDGE_DEPLOY_APPROVED: '1' },
)
assert.equal(blockedRef.allowed, false)

const ok = resolveEdgeDeployIntent(
  [...base, '--deploy', '--confirm-production', '--project-ref', 'ayomhapkzckbhgwxenwr'],
  { SKISTER_EDGE_DEPLOY_APPROVED: '1' },
)
assert.equal(ok.mode, 'deploy')
assert.equal(ok.allowed, true)

const stagingOk = resolveEdgeDeployIntent(
  [...base, '--deploy', '--confirm-staging', '--project-ref', 'ecolzmgcaqmlkxuzweuy'],
  { SKISTER_EDGE_STAGING_DEPLOY_APPROVED: '1' },
)
assert.equal(stagingOk.target, 'staging')

console.log('PASS edge-deploy-guard.test.mjs')