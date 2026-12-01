#!/usr/bin/env node
/**
 * Syncs Edge Function from canonical Skisterapp server/ into make-server-080ebf84/.
 *
 * DEFAULT (fail-closed): sync only — never deploys.
 *
 * Production deploy (explicit):
 *   SKISTER_EDGE_DEPLOY_APPROVED=1 npm run supabase:deploy
 */

import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'
import { fileURLToPath } from 'url'
import { resolveEdgeDeployIntent } from './edge-deploy-guard.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const deployDir = path.join(root, 'supabase/functions/make-server-080ebf84')

const defaultCanonical = path.resolve(root, '../Skisterapp/supabase/functions/server')
const serverDir = process.env.SKISTER_EDGE_CANONICAL
  ? path.resolve(process.env.SKISTER_EDGE_CANONICAL)
  : defaultCanonical

if (!fs.existsSync(serverDir)) {
  console.error(`Canonical Edge source not found: ${serverDir}`)
  process.exit(1)
}

if (!fs.existsSync(deployDir)) {
  fs.mkdirSync(deployDir, { recursive: true })
}

const REQUIRED_MODULES = [
  'index.tsx',
  'kv_store.tsx',
  'account_deletion.tsx',
  'account_deletion_rc.ts',
]

for (const name of fs.readdirSync(serverDir)) {
  if (name.endsWith('.test.ts')) continue
  if (!name.endsWith('.tsx') && !name.endsWith('.ts')) continue
  const destName = name === 'index.tsx' ? 'index.ts' : name
  fs.copyFileSync(path.join(serverDir, name), path.join(deployDir, destName))
  console.log(`Copied ${path.relative(root, serverDir)}/${name} -> make-server-080ebf84/${destName}`)
}

const missing = REQUIRED_MODULES.filter(
  (mod) => !fs.existsSync(path.join(serverDir, mod)),
)
if (missing.length > 0) {
  console.error('Missing required Edge modules in canonical source:', missing.join(', '))
  process.exit(1)
}

const intent = resolveEdgeDeployIntent(process.argv, process.env)

if (!intent.allowed) {
  console.error(`EDGE DEPLOY BLOCKED: ${intent.reason}`)
  process.exit(1)
}

if (intent.mode === 'sync-only') {
  if (intent.implicit) {
    console.log('No --deploy flag: sync only (fail-closed). Use SKISTER_EDGE_DEPLOY_APPROVED=1 npm run supabase:deploy to deploy.')
  } else {
    console.log('Sync only (no supabase deploy).')
  }
  process.exit(0)
}

if (intent.mode === 'deploy-legacy') {
  console.warn('LEGACY DEPLOY PATH (SKISTER_EDGE_ALLOW_LEGACY_DEPLOY=1) — migrate to explicit --deploy flags.')
}

if (intent.dryRun) {
  console.log(`DRY RUN: would deploy ${intent.functionName} to project ${intent.projectRef}`)
  process.exit(0)
}

console.log(`Deploying ${intent.functionName} to project ${intent.projectRef}...`)
execSync(`supabase functions deploy ${intent.functionName} --project-ref ${intent.projectRef} --no-verify-jwt`, {
  cwd: root,
  stdio: 'inherit',
})
console.log('Done.')