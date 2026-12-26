import { join } from 'node:path'
import type { App } from '@jib/config'
import { type JibError, ValidationError, errorsToJibError } from '@jib/errors'
import { type Paths, pathsManagedComposePath } from '@jib/paths'
import { type OverrideService, dockerWriteOverride } from './override.ts'

/** Regenerates the jib-managed compose override file for one app. */
export async function dockerSyncOverride(
  paths: Paths,
  app: string,
  appCfg: App,
): Promise<JibError | undefined> {
  try {
    const services = buildOverrideServices(appCfg.domains)
    if (services instanceof Error) {
      return services
    }
    if (
      appCfg.image &&
      (!appCfg.compose?.length || appCfg.compose[0] === pathsManagedComposePath(paths, app))
    ) {
      // --env-file supplies interpolation only. Generated image projects also need runtime env.
      let service = services.find((item) => item.name === 'app')
      if (!service) {
        service = { name: 'app' }
        services.push(service)
      }
      service.image = appCfg.image
      service.envFile = join(paths.secretsDir, app, '.env')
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
function buildOverrideServices(domains: App['domains']): OverrideService[] | ValidationError {
  const byService = new Map<string, { host: number; container: number }[]>()
  for (const { service, host, host_port, port } of domains) {
    if (!service || !host_port || !port) {
      return new ValidationError('Incomplete mapping for ' + host)
    }
    const ports = byService.get(service) ?? []
    if (!ports.some((entry) => entry.host === host_port && entry.container === port)) {
      ports.push({ host: host_port, container: port })
    }
    byService.set(service, ports)
  }
  return Array.from(byService, ([name, ports]) => ({ name, ports }))
}
