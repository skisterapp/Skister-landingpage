#!/usr/bin/env node
/**
 * Ensures default deploy-edge-function invocation never shells out to supabase deploy.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = path.join(root, 'scripts/deploy-edge-function.js')

const run = (args, env) =>
  spawnSync(process.execPath, [script, ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  })

const implicit = run([], { SKISTER_EDGE_CANONICAL: path.resolve(root, '../Skisterapp/supabase/functions/server') })
assert.equal(implicit.status, 0, implicit.stderr)
assert.match(implicit.stdout, /sync only/i)
assert.doesNotMatch(implicit.stdout + implicit.stderr, /Deploying make-server/)

const deployNoApprove = run(
  ['--deploy', '--confirm-production', '--project-ref', 'ayomhapkzckbhgwxenwr'],
  { SKISTER_EDGE_CANONICAL: path.resolve(root, '../Skisterapp/supabase/functions/server') },
)
assert.notEqual(deployNoApprove.status, 0)
assert.match(deployNoApprove.stderr + deployNoApprove.stdout, /BLOCKED/)

const dryRun = run(
  ['--deploy', '--confirm-production', '--project-ref', 'ayomhapkzckbhgwxenwr'],
  {
    SKISTER_EDGE_CANONICAL: path.resolve(root, '../Skisterapp/supabase/functions/server'),
    SKISTER_EDGE_DEPLOY_APPROVED: '1',
    SKISTER_EDGE_DEPLOY_DRY_RUN: '1',
  },
)
assert.equal(dryRun.status, 0)
assert.match(dryRun.stdout, /DRY RUN/)
assert.doesNotMatch(dryRun.stdout, /Uploading asset/)

console.log('PASS deploy-edge-function.no-deploy.test.mjs')