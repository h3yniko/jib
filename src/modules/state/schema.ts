import { z } from 'zod'

const routeList = z.array(
  z.object({
    host: z.string(),
    service: z.string(),
    port: z.number().int().positive().max(65535),
    host_port: z.number().int().positive().max(65535),
  }),
)

export const CURRENT_SCHEMA_VERSION = 1

/**
 * Persisted deploy and reconciliation state for a single app: deployed
 * SHA/workdir, successful application fingerprints, and a debug-only
 * last-deploy summary a human can `cat`, and the latest automatic attempt.
 * No rollback pointers (rollback is deliberately absent — fix-forward only).
 */
export const AppStateSchema = z.object({
  schema_version: z.number().int().default(CURRENT_SCHEMA_VERSION),
  app: z.string().default(''),
  deployed_sha: z.string().default(''),
  deployed_workdir: z.string().default(''),
  last_auto_attempted_sha: z.string().default(''),
  last_deploy: z.string().default(''),
  last_deploy_status: z.string().default(''),
  last_deploy_error: z.string().default(''),
  // Last deployed Compose model, without any resolved environment or build arguments.
  services: z.array(z.string()).default([]),
  routes: routeList.default([]),
  pending_routes: routeList.optional(),
  // Derived records of successful application, never configuration inputs.
  applied: z
    .object({
      build: z.string().optional(),
      runtime: z.string().optional(),
      ingress: z.string().optional(),
    })
    .default({}),
})

export type AppState = z.infer<typeof AppStateSchema>

/** Builds the empty on-disk state shape for one app. */
export function stateEmpty(app = ''): AppState {
  return AppStateSchema.parse({ app })
}
