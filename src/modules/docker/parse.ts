import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { parse as parseYaml } from 'yaml'

/**
 * Minimal projection of a compose service used by `jib add` to resolve
 * `domain.service` + `domain.port`. Healthchecks, jib.* labels,
 * and host ports are intentionally not surfaced here — `jib add` only asks
 * "what services exist, what does each one publish, what can it expose?".
 */
export interface ComposeService {
  name: string
  /** Raw `ports:` entries from the compose file (normalised to an array). */
  ports: unknown[]
  /** Raw `expose:` entries from the compose file. */
  expose: unknown[]
  /** Environment keys the compose file expects the operator to supply. */
  envRefs: string[]
  /** Build args the compose file expects the operator to supply. */
  buildArgRefs: string[]
}

interface RawBuildConfig {
  args?: unknown
}

interface RawService {
  ports?: unknown[]
  expose?: unknown[]
  environment?: unknown
  build?: string | RawBuildConfig
}

interface RawComposeFile {
  services?: Record<string, RawService>
}

/**
 * Parses one or more compose files from `repoDir` and merges services. Later
 * files override earlier ones field-by-field, matching the Go parser.
 */
export function dockerParseComposeServices(
  repoDir: string,
  composeFiles: string[] = [],
): ComposeService[] {
  const files = composeFiles.length > 0 ? composeFiles : ['docker-compose.yml']
  const merged = new Map<string, RawService>()

  for (const file of files) {
    const data = readFileSync(isAbsolute(file) ? file : join(repoDir, file), 'utf8')
    const cf = (parseYaml(data) ?? {}) as RawComposeFile
    for (const [name, svc] of Object.entries(cf.services ?? {})) {
      const existing = merged.get(name) ?? {}
      const next: RawService = { ...existing }
      if (svc.ports) {
        next.ports = svc.ports
      }
      if (svc.expose) {
        next.expose = svc.expose
      }
      if (svc.environment !== undefined) {
        next.environment = svc.environment
      }
      if (svc.build !== undefined) {
        next.build = svc.build
      }
      merged.set(name, next)
    }
  }

  const out: ComposeService[] = []
  for (const [name, svc] of merged) {
    out.push({
      name,
      ports: svc.ports ?? [],
      expose: svc.expose ?? [],
      envRefs: parseInputRefs(svc.environment),
      buildArgRefs: parseInputRefs(typeof svc.build === 'object' ? svc.build?.args : undefined),
    })
  }
  return out
}

/** Reports whether any compose service declares a `build:` stanza. */
export function dockerHasBuildServices(repoDir: string, composeFiles: string[] = []): boolean {
  const files = composeFiles.length > 0 ? composeFiles : ['docker-compose.yml']
  for (const file of files) {
    const data = readFileSync(isAbsolute(file) ? file : join(repoDir, file), 'utf8')
    const cf = (parseYaml(data) ?? {}) as RawComposeFile
    if (Object.values(cf.services ?? {}).some((service) => service.build !== undefined)) {
      return true
    }
  }
  return false
}

/** Infer a unique TCP target from declared publications and exposed ports. */
export function dockerInferContainerPort(
  service: Pick<ComposeService, 'ports' | 'expose'>,
): number | undefined {
  const candidates = new Set<number>()
  for (const entry of [...service.ports, ...service.expose]) {
    if (typeof entry === 'string' && entry.includes('/') && !entry.endsWith('/tcp')) {
      continue
    }
    if (entry && typeof entry === 'object' && 'protocol' in entry && entry.protocol !== 'tcp') {
      continue
    }
    const value = parseContainerSide(entry)
    if (!value || !Number.isInteger(value) || value < 1 || value > 65535) {
      return
    }
    candidates.add(value)
  }
  return candidates.size === 1 ? [...candidates][0] : undefined
}

/** True when the user's compose file declares a non-empty `ports:` list. */
export function dockerHasPublishedPorts(service: ComposeService): boolean {
  return service.ports.length > 0
}

/** Extract the *container* side of a single `ports:` entry. */
function parseContainerSide(port: unknown): number | undefined {
  if (typeof port === 'number') {
    return port
  }
  if (typeof port === 'string') {
    const stripped = port.split('/')[0] ?? port
    const parts = stripped.split(':')
    // "80" -> container 80; "8080:80" -> 80; "127.0.0.1:8080:80" -> 80
    const tail = parts[parts.length - 1] ?? ''
    const portNumber = Number(tail)
    return Number.isFinite(portNumber) && portNumber > 0 ? portNumber : undefined
  }
  if (port && typeof port === 'object' && 'target' in port) {
    const target = (port as { target: unknown }).target
    if (typeof target === 'number') {
      return target
    }
    if (typeof target === 'string') {
      const portNumber = Number(target)
      return Number.isFinite(portNumber) && portNumber > 0 ? portNumber : undefined
    }
  }
  return undefined
}

/** Discover input names used by either environment or build.args. Compose handles expansion. */
function parseInputRefs(raw: unknown): string[] {
  const refs = new Set<string>()
  function inspect(key: string, value: unknown) {
    if (value === null || value === undefined) {
      if (/^[A-Za-z_]\w*$/.test(key)) {
        refs.add(key)
      }
    } else if (typeof value === 'string') {
      for (const match of value.matchAll(/\$\$|\$\{?([A-Za-z_]\w*)/g)) {
        if (match[1]) {
          refs.add(match[1])
        }
      }
    }
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry !== 'string') {
        continue
      }
      const split = entry.indexOf('=')
      if (split < 0) {
        inspect(entry, undefined)
      } else {
        inspect(entry.slice(0, split), entry.slice(split + 1))
      }
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      inspect(key, value)
    }
  }
  return [...refs]
}
