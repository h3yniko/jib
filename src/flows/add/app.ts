import { type App, AppSchema, type Domain } from '@jib/config'
import { ValidationError } from '@jib/errors'
import type { AddInputs } from './types.ts'

/** Builds the initial draft app config before compose inspection fills in details. */
export function addBuildDraftApp(
  args: { source?: string; branch?: string },
  inputs: AddInputs,
): App | ValidationError {
  return addParseApp({
    ...(inputs.image !== undefined
      ? { image: inputs.image }
      : { repo: inputs.repo, branch: args.branch ?? 'main' }),
    domains: [],
    ...(args.source ? { credentials: args.source } : {}),
    ...(inputs.composeRaw ? { compose: inputs.composeRaw } : {}),
  })
}

/** Parses and validates a complete app config object for add flows. */
export function addParseApp(appObj: Partial<App> & { domains: Domain[] }): App | ValidationError {
  const parsed = AppSchema.safeParse(appObj)
  if (!parsed.success) {
    return new ValidationError(`invalid app config: ${parsed.error.message}`)
  }
  return parsed.data
}
