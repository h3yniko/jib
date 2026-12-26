import { type ComposeService, dockerHasPublishedPorts, dockerInferContainerPort } from '@jib/docker'
import { ValidationError } from '@jib/errors'
import { addUnionScopes } from './config-entries.ts'
import type { ConfigEntry, ConfigScope, EnvEntry } from './types.ts'

export interface AddServiceSummary {
  name: string
  inferredContainerPort?: number
  publishesPorts: boolean
}

/** Splits comma-separated user input into trimmed non-empty values. */
export function addSplitCommaValues(raw?: string | null): string[] {
  return (raw ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
}

/** Parses a single `KEY=VALUE` entry for add-flow env configuration. */
export function addParseEnvEntry(raw: string): EnvEntry | ValidationError {
  const line = raw
  const eq = line.indexOf('=')
  if (
    eq < 1 ||
    !/^[A-Za-z_][A-Za-z0-9_]*$/.test(line.slice(0, eq)) ||
    /[\r\n]/.test(raw) ||
    raw.includes('\0')
  ) {
    return new ValidationError('invalid env entry, expected KEY=VALUE')
  }
  return { key: line.slice(0, eq), value: line.slice(eq + 1) }
}

/** Validates one interactive env entry line and returns a human hint on failure. */
export function addValidateEnvEntry(raw: string): string | undefined {
  return raw.indexOf('=') < 1 ? 'expected KEY=VALUE (example: SECRET_KEY=VALUE)' : undefined
}

/** Summarizes compose services into the smaller add-flow service model. */
export function addSummarizeComposeServices(services: ComposeService[]): AddServiceSummary[] {
  return services.map((service) => {
    const inferredContainerPort = dockerInferContainerPort(service)
    return {
      name: service.name,
      ...(inferredContainerPort !== undefined ? { inferredContainerPort } : {}),
      publishesPorts: dockerHasPublishedPorts(service),
    }
  })
}

/** Deduplicates app variables and combines runtime/build usage across all services. */
export function addDetectedConfigScopes(services: ComposeService[]): Map<string, ConfigScope> {
  const out = new Map<string, ConfigScope>()
  for (const service of services) {
    for (const key of service.envRefs) {
      out.set(key, addUnionScopes(out.get(key) ?? 'runtime', 'runtime'))
    }
    for (const key of service.buildArgRefs) {
      out.set(key, addUnionScopes(out.get(key) ?? 'build', 'build'))
    }
  }
  return out
}

/** Renders the final add plan summary shown before config is written. */
export function addRenderPlanSummary(input: {
  app: string
  composeFiles: string[]
  services: AddServiceSummary[]
  domains: {
    host: string
    service?: string | undefined
    port?: number | undefined
  }[]
  configEntries: ConfigEntry[]
  envFile: string
}): string {
  const lines = [`app "${input.app}"`, `compose: ${input.composeFiles.join(', ')}`]
  lines.push('services:')
  for (const service of input.services) {
    const hosts = input.domains
      .filter((domain) => domain.service === service.name)
      .map(
        (domain) =>
          `${domain.host} → ${service.name}:${domain.port ?? service.inferredContainerPort ?? 'auto'}`,
      )
    const exposure =
      hosts.length > 0
        ? hosts.join(', ')
        : service.publishesPorts
          ? 'ports published by Compose (unmanaged)'
          : 'no managed route'
    lines.push(`  ${service.name}: ${exposure}`)
  }
  for (const domain of input.domains) {
    if (!domain.service) {
      lines.push(`  ${domain.host} → active Compose service:${domain.port ?? 'auto'}`)
    }
  }
  lines.push(
    'Managed environment: ' + input.envFile,
    ...input.configEntries.map((entry) => '  ' + entry.key),
  )
  return lines.join('\n')
}
