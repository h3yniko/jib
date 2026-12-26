import { z } from 'zod'
import { DEFAULT_INGRESS_MAX_BODY_SIZE, configNormalizeByteSize } from './byte-size.ts'

/** Accepts either a string or an array of strings; normalizes to `string[]`. */
export const StringOrSlice = z
  .union([z.string(), z.array(z.string())])
  .transform((value) => (typeof value === 'string' ? [value] : value))

export const GitHubSourceSchema = z
  .object({
    provider: z.literal('github'),
    type: z.enum(['deploy-key', 'app']),
    app_id: z.number().int().positive().optional(),
  })
  .passthrough()

export const SourceSchema = z.discriminatedUnion('provider', [
  GitHubSourceSchema,
  z
    .object({
      provider: z.literal('docker'),
      registry: z.string().regex(/^[a-zA-Z0-9.-]+(?::[0-9]+)?$/),
    })
    .passthrough(),
])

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

export const DomainSchema = z
  .object({
    host: z.string().min(1),
    service: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    ingress: z.enum(['direct', 'cloudflare-tunnel']).optional(),
    container_port: z.never().optional(),
    host_port: z.number().int().min(1).max(65535).optional(),
  })
  .passthrough()

const appFields = z
  .object({
    credentials: z.string().min(1).optional(),
    compose: StringOrSlice.optional(),
    domains: z.array(DomainSchema).default([]),
    // Removed fields must never silently change which workloads run.
    source: z.never().optional(),
    services: z.never().optional(),
    health: z.never().optional(),
    pre_deploy: z.never().optional(),
  })
  .passthrough()

export const GitAppSchema = appFields.extend({
  repo: z.string().min(1),
  branch: z.string().min(1).default('main'),
  image: z.never().optional(),
})
export const ImageRefSchema = z
  .string()
  .regex(
    /^(?:[a-zA-Z0-9.-]+:\d+\/)?[a-zA-Z0-9][a-zA-Z0-9._/-]*(?::[a-zA-Z0-9._-]+)?(?:@sha256:[a-f0-9]{64})?$/,
    'invalid Docker image reference',
  )
export const AppSchema = z.union([
  GitAppSchema,
  appFields.extend({
    image: ImageRefSchema,
    repo: z.never().optional(),
    branch: z.never().optional(),
  }),
])
export type GitApp = z.infer<typeof GitAppSchema>

export const NotificationsSchema = z.object({
  provider: z.literal('telegram'),
  chat_id: z
    .string()
    .regex(
      /^(?:-?[1-9]\d*|@[A-Za-z][A-Za-z0-9_]{4,31})$/,
      'use a numeric chat ID or @public_channel',
    ),
  daily_at: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'use HH:mm (24-hour time)'),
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

export const CONFIG_VERSION = 4
export const ConfigSchema = z
  .object({
    config_version: z.literal(CONFIG_VERSION, {
      errorMap: () => ({
        message: 'Expected config_version 4. Migrate the configuration before upgrading Jib.',
      }),
    }),
    poll_interval: z.string().default('5m'),
    cloudflared: z.boolean().optional(),
    modules: z.never().optional(),
    sources: z.never().optional(),
    credentials: z.record(z.string(), SourceSchema).optional().default({}),
    apps: z.record(z.string(), AppSchema).default({}),
    // Absent: init has not offered setup. False: explicitly skipped or removed.
    // Preserve extensions when reading config, but keep setup's schema limited to public fields.
    notifications: z
      .union([
        NotificationsSchema.extend({
          botToken: z.never().optional(),
          bot_token: z.never().optional(),
        }).passthrough(),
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
export type App = z.infer<typeof AppSchema>
export type Config = z.infer<typeof ConfigSchema>
