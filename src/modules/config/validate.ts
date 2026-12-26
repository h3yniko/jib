import { ValidationError } from '@jib/errors'
import { pathsIsDockerHubRepo } from '@jib/paths'
import { type Config, CONFIG_VERSION } from './schema.ts'

const APP_NAME_RE = /^[a-z0-9][a-z0-9-]*$/
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/
// GitHub slug: `owner/name` - both segments [A-Za-z0-9._-], no `..`, no slashes.
const GITHUB_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/
const EXTERNAL_REPO_PREFIXES = ['file://', 'http://', 'https://', 'ssh://', 'git://']

/**
 * Returns an error message if `repo` is not a supported shape, else `null`.
 * Accepted: `"local"`, `""`, an absolute path, a scheme URL, `git@host:path`,
 * or an `owner/name` GitHub slug. Rejects anything containing `..` segments
 * or embedded slashes beyond the one in the GitHub slug - those would let a
 * maliciously-crafted config escape `$JIB_ROOT/repos/` via `repoPath`.
 */
export function configValidateRepo(repo: string): string | null {
  if (repo === '' || repo === 'local') {
    return null
  }
  if (repo.includes('..')) {
    return 'contains ".." path segment'
  }
  if (repo.startsWith('/')) {
    return null
  }
  if (repo.startsWith('https://hub.docker.com/')) {
    return pathsIsDockerHubRepo(repo) ? null : 'must point to a Docker Hub repository page'
  }
  if (repo.startsWith('docker://') || repo.startsWith('dockerhub://')) {
    return pathsIsDockerHubRepo(repo)
      ? null
      : 'must include a valid image ref after docker:// or dockerhub://'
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
  return 'must be "local", "owner/name", docker://image, dockerhub://image, a Docker Hub URL, an absolute path, or a file://, http(s)://, ssh://, git://, or git@host: URL'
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

/** Runs config-level checks that zod can't express. */
export function configValidate(cfg: Config): ValidationError | undefined {
  const errs: string[] = []
  if (
    !Number.isInteger(cfg.config_version) ||
    cfg.config_version < 1 ||
    cfg.config_version > CONFIG_VERSION
  ) {
    return new ValidationError(`Unsupported config_version. Expected 1 through ${CONFIG_VERSION}.`)
  }
  const hosts = new Map<string, string>()

  if (configParseDuration(cfg.poll_interval) === null) {
    errs.push(`poll_interval: invalid duration "${cfg.poll_interval}"`)
  }

  const sourceNames = new Set(Object.keys(cfg.sources))
  for (const name of sourceNames) {
    if (!APP_NAME_RE.test(name)) {
      errs.push(`sources '${name}': name must match [a-z0-9-]+`)
    }
    const source = cfg.sources[name]
    if (source?.driver === 'github' && source.type === 'app' && source.app_id === undefined) {
      errs.push(`sources '${name}': app_id is required for driver github type app`)
    }
  }

  let needsCloudflared = false
  for (const [name, app] of Object.entries(cfg.apps)) {
    if (!APP_NAME_RE.test(name)) {
      errs.push(`app '${name}': name must match [a-z0-9-]+`)
    }
    const repoErr = configValidateRepo(app.repo)
    if (repoErr) {
      errs.push(`app '${name}': repo "${app.repo}" ${repoErr}`)
    }
    if (app.source && app.repo !== 'local' && !sourceNames.has(app.source)) {
      errs.push(`app '${name}': source "${app.source}" not found in sources`)
    }
    if (app.image && app.repo !== 'local') {
      errs.push(`app '${name}': image-backed apps must use repo "local"`)
    }
    for (const domain of app.domains) {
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
    for (const health of app.health ?? []) {
      if (!health.path.startsWith('/')) {
        errs.push(`app '${name}': health check path must start with '/'`)
      }
    }
  }

  if (needsCloudflared && cfg.modules.cloudflared !== true) {
    errs.push('modules.cloudflared: must be enabled when any domain uses cloudflare-tunnel ingress')
  }

  return errs.length > 0 ? new ValidationError(errs.join('\n')) : undefined
}
