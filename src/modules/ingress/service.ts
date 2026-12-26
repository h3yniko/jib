import type { App, Config } from '@jib/config'
import { type JibError, ValidationError } from '@jib/errors'
import type { Paths } from '@jib/paths'
import { ingressCreateOperator } from './backends/index.ts'
import { ingressApplyNginxConfigLocked } from './backends/nginx/config.ts'
import { ingressWithLock } from './lock.ts'
import type { IngressClaim, IngressProgress } from './types.ts'

/** Builds the ingress claim for one app, or returns a typed port error. */
export function ingressBuildClaim(app: string, appCfg: App): IngressClaim | ValidationError | null {
  if (appCfg.domains.length === 0) {
    return null
  }
  const domains: IngressClaim['domains'] = []
  for (const domain of appCfg.domains) {
    const port = getIngressPort(app, domain.host, domain.host_port)
    if (port instanceof Error) {
      return port
    }
    domains.push({
      host: domain.host,
      port,
      isTunnel: domain.ingress === 'cloudflare-tunnel',
    })
  }
  return { app, domains }
}

/** Reconcile global settings and this app's routes under a single lock. */
export async function ingressApplyApp(
  ctx: { paths: Paths; cfg: Config },
  app: string,
  ops = { applyGlobal: ingressApplyNginxConfigLocked, createOperator: ingressCreateOperator },
): Promise<JibError | undefined> {
  const appCfg = ctx.cfg.apps[app]
  if (!appCfg) {
    return new ValidationError(`App ${app} missing from config`)
  }
  const claim = ingressBuildClaim(app, appCfg)
  if (claim instanceof Error) {
    return claim
  }
  return ingressWithLock(ctx.paths, async () => {
    const error = await ops.applyGlobal(ctx.paths, ctx.cfg)
    if (error) {
      return error
    }
    const operator = ops.createOperator(ctx.paths)
    return claim ? operator.claim(claim) : operator.release(app)
  })
}

export function ingressRelease(
  paths: Paths,
  app: string,
  onProgress?: (progress: IngressProgress) => void,
  createOperator = ingressCreateOperator,
) {
  return ingressWithLock(paths, () => createOperator(paths).release(app, onProgress))
}

/** Returns a domain port or a validation error when the resolved config is incomplete. */
function getIngressPort(
  app: string,
  host: string,
  port: number | undefined,
): number | ValidationError {
  if (port !== undefined) {
    return port
  }
  return new ValidationError(`ingress port missing for app "${app}" domain "${host}"`)
}
