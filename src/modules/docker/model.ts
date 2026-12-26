import type { App } from '@jib/config'
import { ValidationError } from '@jib/errors'
import { z } from 'zod'

// Only project the fields needed for validation. Never include the resolved model in errors.
const serviceSchema = z.object({
  image: z.string().optional(),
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
  const active = Object.values(services)
  if (app.image && (active.length !== 1 || active[0]?.image !== app.image)) {
    return new ValidationError('Expected one Compose service matching the configured image')
  }
  return validatePublications(services, app.domains)
}

function validatePublications(services: z.infer<typeof servicesSchema>, domains: App['domains']) {
  const publications = new Map<number, { name: string; target: number; ip: string | undefined }[]>()
  for (const [name, service] of Object.entries(services)) {
    if (service.volumes?.some((volume) => volume.type === 'bind')) {
      return new ValidationError(
        `Service "${name}" uses a host bind mount. Use a named volume for Jib apps.`,
      )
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
    const matches = publications.get(route.host_port ?? 0)
    const binding = matches?.[0]
    if (
      !binding ||
      matches?.length !== 1 ||
      (route.service && binding.name !== route.service) ||
      binding.target !== route.port ||
      binding.ip !== '127.0.0.1'
    ) {
      return new ValidationError(
        `Expected one matching TCP publication for ${route.host} at 127.0.0.1:${route.host_port ?? '?'} in the active Compose services`,
      )
    }
  }
}
