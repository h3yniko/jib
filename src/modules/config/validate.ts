import { ValidationError } from '@jib/errors'
import { pathsIsExternalRepoURL } from '@jib/paths'
import { type App, type Config, CONFIG_VERSION } from './schema.ts'

const APP_NAME_RE = /^[a-z0-9][a-z0-9-]*$/
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/
// GitHub slug: `owner/name` - both segments [A-Za-z0-9._-], no `..`, no slashes.
const GITHUB_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/
const EXTERNAL_REPO_PREFIXES = ['file://', 'http://', 'https://', 'ssh://', 'git://']

/** Supported Git remotes, including file:// URLs for Git repositories. */
export function configValidateRepo(repo: string): string | null {
  if (repo.includes('..')) {
    return 'contains ".." path segment'
  }
  if (repo.startsWith('/')) {
    return null
  }
  if (repo.startsWith('https://hub.docker.com/')) {
    return 'use image instead of a Docker Hub URL'
  }
  if (repo.startsWith('git@') && /^git@[^:\s]+:[^\s]+$/.test(repo)) {
    return null
  }
  for (const prefix of EXTERNAL_REPO_PREFIXES) {
    if (repo.startsWith(prefix)) {
      return null
    }
  }
  if (GITHUB_SLUG_RE.test(repo)) {
    return null
  }
  return 'must be a Git owner/name or remote URL'
}

/**
 * Parses a duration string like `5m`, `30s`, `1h`, `1h30m`, `1.5h`, `0s`.
 * Returns milliseconds, or `null` on parse failure. Supported units: `s`, `m`,
 * `h`. Non-negative only - `-5s`, empty strings, unit-less numbers (`5`), and
 * any unknown unit all return `null`. Narrower than Go's `time.ParseDuration`
 * (no `ns`/`us`/`ms`) but covers every value jib's config actually uses.
 */
export function configParseDuration(raw: string): number | null {
  if (!raw) {
    return null
  }
  const units: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000 }
  const re = /(\d+(?:\.\d+)?)([smh])/g
  let total = 0
  let matched = 0
  for (const match of raw.matchAll(re)) {
    const [, amount, unit] = match
    const mult = unit ? units[unit] : undefined
    if (!mult || amount === undefined) {
      return null
    }
    total += Number.parseFloat(amount) * mult
    matched += match[0].length
  }
  return matched === raw.length && matched > 0 ? total : null
}

/** A credential applies to one source type and registry. Validate before contacting the remote. */
export function configValidateCredentials(cfg: Config, app: App) {
  if (!app.credentials) {
    return
  }
  const credential = cfg.credentials[app.credentials]
  if (!Object.hasOwn(cfg.credentials, app.credentials) || !credential) {
    return new ValidationError('Unknown credentials: ' + app.credentials)
  }
  if (app.image && credential.provider === 'docker') {
    const first = app.image.split('/')[0]!
    const registry =
      app.image.includes('/') &&
      (first.includes('.') || first.includes(':') || first === 'localhost')
        ? first
        : 'docker.io'
    if (registry !== credential.registry) {
      return new ValidationError('Credentials are for a different registry')
    }
  } else if (!app.repo || credential.provider !== 'github' || pathsIsExternalRepoURL(app.repo)) {
    return new ValidationError('Credentials do not match the source')
  }
}

/** Runs config-level checks that zod can't express. */
export function configValidate(cfg: Config): ValidationError | undefined {
  const errs: string[] = []
  if (cfg.config_version !== CONFIG_VERSION) {
    return new ValidationError('Expected config_version 4.')
  }
  const hosts = new Map<string, string>()

  if (configParseDuration(cfg.poll_interval) === null) {
    errs.push(`poll_interval: invalid duration "${cfg.poll_interval}"`)
  }

  const sourceNames = new Set(Object.keys(cfg.credentials))
  for (const name of sourceNames) {
    if (!APP_NAME_RE.test(name)) {
      errs.push(`credentials '${name}': name must match [a-z0-9-]+`)
    }
    const source = cfg.credentials[name]
    if (source?.provider === 'github' && source.type === 'app' && source.app_id === undefined) {
      errs.push(`credentials '${name}': app_id is required for provider github type app`)
    }
  }

  let needsCloudflared = false
  for (const [name, app] of Object.entries(cfg.apps)) {
    if (!APP_NAME_RE.test(name)) {
      errs.push(`app '${name}': name must match [a-z0-9-]+`)
    }
    if (app.repo) {
      const repoErr = configValidateRepo(app.repo)
      if (repoErr) {
        errs.push(`app '${name}': repo ${repoErr}`)
      }
    }
    const mismatch = configValidateCredentials(cfg, app)
    if (mismatch) {
      errs.push(`app '${name}': ${mismatch.message}`)
    }
    for (const domain of app.domains) {
      if (domain.host_port !== undefined) {
        errs.push(`app '${name}': host_port is managed by Jib`)
      }
      const owner = hosts.get(domain.host)
      if (owner) {
        errs.push(`app '${name}': hostname "${domain.host}" already assigned to '${owner}'`)
      }
      hosts.set(domain.host, name)
      if (domain.host !== domain.host.toLowerCase() || !DOMAIN_RE.test(domain.host)) {
        errs.push(`app '${name}': invalid hostname "${domain.host}"`)
      }
      if (domain.ingress === 'cloudflare-tunnel') {
        needsCloudflared = true
      }
    }
  }

  if (needsCloudflared && cfg.cloudflared !== true) {
    errs.push('cloudflared: must be enabled when any domain uses cloudflare-tunnel ingress')
  }

  return errs.length > 0 ? new ValidationError(errs.join('\n')) : undefined
}
