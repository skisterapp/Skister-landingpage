/**
 * Fail-closed Edge deploy gate. Default: sync/prepare only.
 * Production deploy requires explicit flags + SKISTER_EDGE_DEPLOY_APPROVED=1.
 */

const PRODUCTION_PROJECT_REF = 'ayomhapkzckbhgwxenwr'
const PRODUCTION_FUNCTION = 'make-server-080ebf84'

export function resolveEdgeDeployIntent(argv, env = process.env) {
  const args = argv.slice(2)
  const dryRun = env.SKISTER_EDGE_DEPLOY_DRY_RUN === '1'

  if (args.includes('--deploy')) {
    if (!args.includes('--confirm-production')) {
      return {
        allowed: false,
        mode: 'blocked',
        reason: 'Missing --confirm-production (required with --deploy).',
      }
    }
    const refIdx = args.indexOf('--project-ref')
    const projectRef = refIdx >= 0 ? args[refIdx + 1] : env.SKISTER_EDGE_PROJECT_REF
    if (projectRef !== PRODUCTION_PROJECT_REF) {
      return {
        allowed: false,
        mode: 'blocked',
        reason: `Missing or invalid --project-ref ${PRODUCTION_PROJECT_REF}.`,
      }
    }
    if (env.SKISTER_EDGE_DEPLOY_APPROVED !== '1') {
      return {
        allowed: false,
        mode: 'blocked',
        reason: 'Set SKISTER_EDGE_DEPLOY_APPROVED=1 to deploy production Edge.',
      }
    }
    return {
      allowed: true,
      mode: 'deploy',
      projectRef,
      functionName: PRODUCTION_FUNCTION,
      dryRun,
    }
  }

  if (args.includes('--sync-only') || args.includes('--prepare')) {
    return { allowed: true, mode: 'sync-only', dryRun }
  }

  // Fail closed: unknown invocation defaults to sync-only, never deploy.
  if (env.SKISTER_EDGE_ALLOW_LEGACY_DEPLOY === '1') {
    return {
      allowed: true,
      mode: 'deploy-legacy',
      projectRef: PRODUCTION_PROJECT_REF,
      functionName: PRODUCTION_FUNCTION,
      dryRun,
      legacyWarning: true,
    }
  }

  return {
    allowed: true,
    mode: 'sync-only',
    implicit: true,
    dryRun,
  }
}