import { configAllocatePort, type App, type Config } from '@jib/config'
import { dockerInferContainerPort, type DockerCompose } from '@jib/docker'
import { ValidationError } from '@jib/errors'
import type { Paths } from '@jib/paths'
import { type AppState, stateAcquireLock, stateLoad, stateSave } from '@jib/state'
import { z } from 'zod'

const serviceSchema = z.record(
  z.object({
    ports: z.array(z.unknown()).default([]),
    expose: z.array(z.unknown()).default([]),
  }),
)

/** Resolve against Compose before the managed override. Never infer a port from a previous deployment. */
export async function reconcileRoutes(
  ctx: { cfg: Config; paths: Paths },
  app: App,
  state: AppState,
  compose: DockerCompose,
) {
  if (!app.domains.length) {
    state.pending_routes = []
    return app
  }
  const base = await compose.resolvedConfig(false)
  if (base instanceof Error) {
    return base
  }
  const services = serviceSchema.safeParse(base.services)
  if (!services.success) {
    return new ValidationError('Invalid Compose services')
  }
  const names = Object.keys(services.data)
  const resolved = []
  for (const domain of app.domains) {
    const service = domain.service ?? (names.length === 1 ? names[0] : undefined)
    const spec = service && services.data[service]
    if (!service || !spec) {
      return new ValidationError(`Specify an active Compose service for ${domain.host}`)
    }
    const port = domain.port ?? dockerInferContainerPort(spec)
    if (!port) {
      return new ValidationError(
        `Specify port for ${domain.host}: expected one TCP port on ${service}`,
      )
    }
    resolved.push({ ...domain, port, service })
  }
  // The caller holds the app lock. Serialize reservations across apps, including stopped apps.
  const release = await stateAcquireLock(ctx.paths.locksDir, '_ports')
  if (release instanceof Error) {
    return release
  }
  try {
    const used = new Set<number>()
    for (const name of Object.keys(ctx.cfg.apps)) {
      if (name === state.app) {
        continue
      }
      const other = await stateLoad(ctx.paths.stateDir, name)
      if (other instanceof Error) {
        return other
      }
      for (const route of [...other.routes, ...(other.pending_routes ?? [])]) {
        used.add(route.host_port)
      }
    }
    const previous = [...state.routes, ...(state.pending_routes ?? [])]
    // A newly added domain may come before an existing one while its port is unbound.
    const reserved = new Set([...used, ...previous.map((route) => route.host_port)])
    const domains = []
    const routes: AppState['routes'] = []
    for (const domain of resolved) {
      const { host, service, port } = domain
      const matches = (route: AppState['routes'][number]) =>
        route.service === service && route.port === port
      const existing =
        routes.find(matches) ??
        previous.find((route) => route.host === host && matches(route)) ??
        previous.find(matches)
      const host_port = existing?.host_port ?? (await configAllocatePort(reserved))
      if (host_port instanceof Error) {
        return host_port
      }
      if (
        used.has(host_port) &&
        !routes.some((route) => matches(route) && route.host_port === host_port)
      ) {
        return new ValidationError(`Duplicate host port reservation: ${host_port}`)
      }
      used.add(host_port)
      reserved.add(host_port)
      routes.push({ host, service, port, host_port })
      domains.push({ ...domain, host_port })
    }
    state.pending_routes = routes
    const error = await stateSave(ctx.paths.stateDir, state.app, state)
    return error ?? { ...app, domains }
  } finally {
    await release()
  }
}
