import { configLoadContext } from '@jib/config'
import { InternalError, type JibError, ValidationError } from '@jib/errors'
import { dockerComposeFor } from './compose-for.ts'

/** Shared arg parsing and service resolution for `jib exec` and `jib run`. */
export interface ExecParts {
  app: string
  service: string
  cmd: string[]
}

/** Executes a command in an existing app container. */
export async function dockerExecApp(parts: ExecParts): Promise<JibError | undefined> {
  if (!parts.cmd.length) {
    return new ValidationError('command required — usage: jib exec <app> [service] -- <cmd>')
  }
  const resolved = await resolveShell(parts)
  if (resolved instanceof Error) {
    return resolved
  }
  const error = await resolved.compose.exec(resolved.service, parts.cmd)
  if (error) {
    return new InternalError(`exec failed for app "${parts.app}": ${error.message}`, {
      cause: error,
    })
  }
}

/** Runs a one-off app container, using its default command when none is supplied. */
export async function dockerRunApp(parts: ExecParts): Promise<JibError | undefined> {
  const resolved = await resolveShell(parts)
  if (resolved instanceof Error) {
    return resolved
  }
  const error = await resolved.compose.run(resolved.service, parts.cmd)
  if (error) {
    return new InternalError(`run failed for app "${parts.app}": ${error.message}`, {
      cause: error,
    })
  }
}

/** Loads the app's Compose runner and resolves an omitted service without starting containers. */
async function resolveShell(parts: ExecParts) {
  const loaded = await configLoadContext()
  if (loaded instanceof Error) {
    return loaded
  }
  const { cfg, paths } = loaded
  const compose = dockerComposeFor(cfg, paths, parts.app)
  if (compose instanceof Error) {
    return compose
  }
  if (parts.service) {
    return { compose, service: parts.service }
  }
  const model = await compose.resolvedConfig()
  if (model instanceof Error) {
    return model
  }
  const services =
    model.services && typeof model.services === 'object' ? Object.keys(model.services) : []
  if (services.length !== 1) {
    return new ValidationError(
      `app "${parts.app}" has ${services.length} active services (${services.join(', ')}); specify one explicitly`,
    )
  }
  return { compose, service: services[0]! }
}
