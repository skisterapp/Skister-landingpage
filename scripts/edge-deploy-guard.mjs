/**
 * Fail-closed Edge deploy gate. Default: sync/prepare only.
 * Production deploy requires explicit flags + SKISTER_EDGE_DEPLOY_APPROVED=1.
 */

const PRODUCTION_PROJECT_REF = 'ayomhapkzckbhgwxenwr'
const STAGING_PROJECT_REF = 'ecolzmgcaqmlkxuzweuy'
const PRODUCTION_FUNCTION = 'make-server-080ebf84'

function readProjectRef(args, env) {
  const refIdx = args.indexOf('--project-ref')
  return refIdx >= 0 ? args[refIdx + 1] : env.SKISTER_EDGE_PROJECT_REF
}

export function resolveEdgeDeployIntent(argv, env = process.env) {
  const args = argv.slice(2)
  const dryRun = env.SKISTER_EDGE_DEPLOY_DRY_RUN === '1'

  if (args.includes('--deploy')) {
    if (args.includes('--confirm-staging')) {
      if (args.includes('--confirm-production')) {
        return {
          allowed: false,
          mode: 'blocked',
          reason: 'Cannot combine --confirm-staging with --confirm-production.',
        }
      }
      if (env.SKISTER_EDGE_DEPLOY_APPROVED === '1') {
        return {
          allowed: false,
          mode: 'blocked',
          reason: 'SKISTER_EDGE_DEPLOY_APPROVED=1 is production-only; use SKISTER_EDGE_STAGING_DEPLOY_APPROVED=1 for staging.',
        }
      }
      const projectRef = readProjectRef(args, env)
      if (projectRef !== STAGING_PROJECT_REF) {
        return {
          allowed: false,
          mode: 'blocked',
          reason: `Staging deploy requires --project-ref ${STAGING_PROJECT_REF}.`,
        }
      }
      if (env.SKISTER_EDGE_STAGING_DEPLOY_APPROVED !== '1') {
        return {
          allowed: false,
          mode: 'blocked',
          reason: 'Set SKISTER_EDGE_STAGING_DEPLOY_APPROVED=1 to deploy staging Edge.',
        }
      }
      return {
        allowed: true,
        mode: 'deploy',
        projectRef,
        functionName: PRODUCTION_FUNCTION,
        dryRun,
        target: 'staging',
      }
    }

    if (!args.includes('--confirm-production')) {
      return {
        allowed: false,
        mode: 'blocked',
        reason: 'Missing --confirm-production or --confirm-staging (required with --deploy).',
      }
    }
    const projectRef = readProjectRef(args, env)
    if (projectRef === STAGING_PROJECT_REF) {
      return {
        allowed: false,
        mode: 'blocked',
        reason: 'Staging ref cannot use production confirm; use --confirm-staging and SKISTER_EDGE_STAGING_DEPLOY_APPROVED=1.',
      }
    }
    if (projectRef !== PRODUCTION_PROJECT_REF) {
      return {
        allowed: false,
        mode: 'blocked',
        reason: `Missing or invalid --project-ref ${PRODUCTION_PROJECT_REF}.`,
      }
    }
    if (env.SKISTER_EDGE_STAGING_DEPLOY_APPROVED === '1') {
      return {
        allowed: false,
        mode: 'blocked',
        reason: 'Unset SKISTER_EDGE_STAGING_DEPLOY_APPROVED when deploying production.',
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
      target: 'production',
    }
  }

  if (args.includes('--sync-only') || args.includes('--prepare')) {
    return { allowed: true, mode: 'sync-only', dryRun }
  }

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