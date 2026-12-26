import type { App } from '@jib/config'
import { type JibError, ValidationError, errorsToJibError } from '@jib/errors'
import { type Paths, pathsManagedComposePath } from '@jib/paths'
import { type OverrideService, dockerWriteOverride } from './override.ts'
import { dockerParseComposeServices } from './parse.ts'

/** Regenerates the jib-managed compose override file for one app. */
export async function dockerSyncOverride(
  paths: Paths,
  app: string,
  appCfg: App,
  workdir: string,
): Promise<JibError | undefined> {
  try {
    const parsed = dockerParseComposeServices(workdir, appCfg.compose ?? [])
    const services = buildOverrideServices(parsed, appCfg.domains)
    if (services instanceof Error) {
      return services
    }
    if (appCfg.image && appCfg.compose?.[0] === pathsManagedComposePath(paths, app)) {
      const service = services.find((item) => item.name === 'app')
      if (service) {
        service.image = appCfg.image
      } else {
        services.push({ name: 'app', image: appCfg.image })
      }
    }
    const written = await dockerWriteOverride(paths.overridesDir, app, services)
    if (written instanceof Error) {
      return written
    }
  } catch (error) {
    return errorsToJibError(error)
  }
}

/**
 * Groups ingress mappings by compose service and returns the jib-managed
 * override payload used during deploy.
 */
function buildOverrideServices(
  parsed: { name: string }[],
  domains: App['domains'],
): OverrideService[] | ValidationError {
  const byService = new Map<string, { host: number; container: number }[]>()
  const single = parsed.length === 1 ? parsed[0]?.name : undefined
  for (const domain of domains) {
    const target = domain.service ?? single
    if (domain.service && !parsed.some((service) => service.name === domain.service)) {
      return new ValidationError(`No Compose service "${domain.service}" for ${domain.host}`)
    }
    if (domain.port === undefined || (domain.container_port !== undefined && !target)) {
      return new ValidationError(`Incomplete or ambiguous port mapping for ${domain.host}`)
    }
    if (!target || domain.container_port === undefined) {
      continue
    }
    const ports = byService.get(target) ?? []
    if (
      !ports.some((port) => port.host === domain.port && port.container === domain.container_port)
    ) {
      ports.push({ host: domain.port, container: domain.container_port })
    }
    byService.set(target, ports)
  }

  return parsed
    .filter((service) => byService.has(service.name))
    .map((service) => ({ name: service.name, ports: byService.get(service.name) ?? [] }))
}
