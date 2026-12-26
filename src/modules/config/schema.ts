import { z } from 'zod'
import { DEFAULT_INGRESS_MAX_BODY_SIZE, configNormalizeByteSize } from './byte-size.ts'

/** Accepts either a string or an array of strings; normalizes to `string[]`. */
export const StringOrSlice = z
  .union([z.string(), z.array(z.string())])
  .transform((value) => (typeof value === 'string' ? [value] : value))

export const GitHubSourceSchema = z
  .object({
    driver: z.literal('github'),
    type: z.enum(['key', 'app']),
    app_id: z.number().int().positive().optional(),
  })
  .passthrough()

export const SourceSchema = z.discriminatedUnion('driver', [GitHubSourceSchema])

export const ByteSizeSchema = z.string().transform((value, ctx) => {
  const normalized = configNormalizeByteSize(value)
  if (!normalized) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'must be an integer byte size like 1048576, 10m, or 10mb',
    })
    return z.NEVER
  }
  return normalized
})

export const IngressConfigSchema = z
  .object({
    max_body_size: ByteSizeSchema.default(DEFAULT_INGRESS_MAX_BODY_SIZE),
  })
  .passthrough()

// NOTE: `port` is the *host* port jib proxies to, and is only needed when a
// service has ingress. It is optional at parse time because `jib add`
// populates it via `allocatePort` before the first `writeConfig`.
// `container_port` is the port exposed *inside* the container. Both are
// optional on input; the CLI fills them in only for ingress-backed routes.
export const DomainSchema = z
  .object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535).optional(),
    container_port: z.number().int().min(1).max(65535).optional(),
    ingress: z.enum(['', 'direct', 'cloudflare-tunnel']).optional(),
    // Compose service name this domain targets. Required when the compose
    // file has multiple services; `jib add` auto-fills it for single-service
    // apps. The deploy engine uses it to attach the `!override` ports list to the
    // right service.
    service: z.string().min(1).optional(),
  })
  .passthrough()

export const HealthCheckSchema = z
  .object({
    path: z.string(),
    port: z.number().int().min(1).max(65535),
  })
  .passthrough()

// Refuse legacy setup that would silently drop a migration on the next deployment.
export const AppSchema = z.preprocess(
  (value, ctx) => {
    if (value && typeof value === 'object' && 'pre_deploy' in value) {
      const legacy = value.pre_deploy
      if (!Array.isArray(legacy) || legacy.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['pre_deploy'],
          message:
            'Move migration services into Compose depends_on with condition service_completed_successfully, then remove pre_deploy from the Jib config.',
        })
      }
      return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'pre_deploy'))
    }
    return value
  },
  z
    .object({
      repo: z.string().min(1),
      image: z.string().min(1).optional(),
      source: z.string().optional(),
      branch: z.string().default('main'),
      compose: StringOrSlice.optional(),
      health: z.array(HealthCheckSchema).optional(),
      domains: z.array(DomainSchema).default([]),
      services: z.array(z.string()).optional(),
    })
    .passthrough(),
)

export const NotificationsSchema = z.object({
  chatId: z
    .string()
    .regex(
      /^(?:-?[1-9]\d*|@[A-Za-z][A-Za-z0-9_]{4,31})$/,
      'use a numeric chat ID or @public_channel',
    ),
  dailyAt: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'use HH:mm (24-hour time)'),
  timezone: z
    .string()
    .refine((value) => {
      if (!/^[A-Za-z0-9_+/-]+$/.test(value)) {
        return false
      }
      try {
        new Intl.DateTimeFormat('en', { timeZone: value }).format()
        return true
      } catch {
        return false
      }
    }, 'use an IANA timezone, for example Europe/Berlin or UTC')
    .transform(
      (value) => new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone,
    ),
})

export type NotificationsConfig = z.infer<typeof NotificationsSchema>

export const CONFIG_VERSION = 3
export const ConfigSchema = z
  .object({
    config_version: z.number().int().positive().max(CONFIG_VERSION),
    poll_interval: z.string().default('5m'),
    modules: z.record(z.string(), z.boolean()).optional().default({}),
    sources: z.record(z.string(), SourceSchema).optional().default({}),
    apps: z.record(z.string(), AppSchema).default({}),
    // Absent: init has not offered setup. False: explicitly skipped or removed.
    // Preserve extensions when reading config, but keep setup's schema limited to public fields.
    notifications: z
      .union([
        NotificationsSchema.extend({ botToken: z.never().optional() }).passthrough(),
        z.literal(false),
      ])
      .optional(),
    ingress: IngressConfigSchema.optional(),
  })
  .passthrough()

export type GitHubSource = z.infer<typeof GitHubSourceSchema>
export type Source = z.infer<typeof SourceSchema>
export type IngressConfig = z.infer<typeof IngressConfigSchema>
export type Domain = z.infer<typeof DomainSchema>
export type HealthCheck = z.infer<typeof HealthCheckSchema>
export type App = z.infer<typeof AppSchema>
export type Config = z.infer<typeof ConfigSchema>
