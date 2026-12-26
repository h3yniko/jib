import type { App } from '@jib/config'
import { ValidationError } from '@jib/errors'
import { z } from 'zod'

// Only project the fields needed for validation. Never include the resolved model in errors.
const serviceSchema = z.object({
  image: z.string().optional(),
  depends_on: z.record(z.string(), z.unknown()).optional(),
  volumes: z.array(z.object({ type: z.string() })).optional(),
  ports: z
    .array(
      z.object({
        host_ip: z.string().optional(),
        published: z.union([z.string(), z.number()]).optional(),
        target: z.number(),
        protocol: z.string().optional(),
      }),
    )
    .optional(),
})
const servicesSchema = z.record(z.string(), serviceSchema)

/** Validate the actual merged Compose model before a build, up or route change. */
export function dockerValidateModel(app: App, model: Record<string, unknown>) {
  const parsed = servicesSchema.safeParse(model.services)
  if (!parsed.success || !Object.keys(parsed.data).length) {
    return new ValidationError('Expected services in the resolved Compose config')
  }
  const services = parsed.data
  const selected = new Set(app.services?.length ? app.services : Object.keys(services))
  for (const name of selected) {
    const service = services[name]
    if (!service) {
      return new ValidationError(`Missing selected Compose service "${name}"`)
    }
    for (const dependency of Object.keys(service.depends_on ?? {})) {
      if (Object.hasOwn(services, dependency)) {
        selected.add(dependency)
      }
    }
  }
  if (
    app.image &&
    (selected.size !== 1 || services[Array.from(selected)[0] ?? '']?.image !== app.image)
  ) {
    return new ValidationError(
      'Expected a single selected Compose service matching the configured image',
    )
  }
  return validatePublications(services, selected, app.domains)
}

function validatePublications(
  services: z.infer<typeof servicesSchema>,
  selected: Set<string>,
  domains: App['domains'],
) {
  const publications = new Map<number, { name: string; target: number; ip: string | undefined }[]>()
  for (const [name, service] of Object.entries(services)) {
    if (service.volumes?.some((volume) => volume.type === 'bind')) {
      return new ValidationError(
        `Service "${name}" uses a host bind mount. Use a named volume for Jib apps.`,
      )
    }
    if (!selected.has(name)) {
      continue
    }
    for (const port of service.ports ?? []) {
      if (!port.published || (port.protocol ?? 'tcp') !== 'tcp') {
        continue
      }
      if (port.host_ip && !['127.0.0.1', '0.0.0.0'].includes(port.host_ip)) {
        continue
      }
      const host = Number(port.published)
      const entries = publications.get(host) ?? []
      entries.push({ name, target: port.target, ip: port.host_ip })
      publications.set(host, entries)
    }
  }
  for (const route of domains) {
    const matches = publications.get(route.port ?? 0)
    const binding = matches?.[0]
    if (
      !binding ||
      matches?.length !== 1 ||
      (route.service && binding.name !== route.service) ||
      (route.container_port !== undefined &&
        (binding.target !== route.container_port || binding.ip !== '127.0.0.1'))
    ) {
      return new ValidationError(
        `Expected one matching TCP publication for ${route.host} at 127.0.0.1:${route.port ?? '?'} in the selected Compose services`,
      )
    }
  }
}
