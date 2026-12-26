import { join } from 'node:path'
import type { Config } from '@jib/config'
import type { JibError } from '@jib/errors'
import { loggingCreateLogger } from '@jib/logging'
import { type Paths, pathsCredsPath, pathsPathExistsResult } from '@jib/paths'
import { sourceDriver, sourceDrivers } from './registry.ts'
import type { SourceSelectOption, SourceSetupOption, SourceStatus } from './types.ts'

/** Lists configured sources as picker choices, including driver-specific hints. */
export function sourcesConfiguredOptions(cfg: Config): SourceSelectOption[] {
  return Object.entries(cfg.credentials)
    .filter(([, credential]) => credential.provider === 'github')
    .map(([name, source]) => {
      const driver = sourceDriver(source.provider)
      return {
        value: `existing:${name}`,
        label: name,
        ...(driver ? { hint: driver.describe(source) } : {}),
      }
    })
}

/** Lists source drivers that can create new source credentials interactively. */
export function sourcesAvailableSetupOptions(): SourceSetupOption[] {
  return sourceDrivers().flatMap((driver) =>
    driver.setup ? [{ value: driver.name, label: driver.setupLabel ?? driver.name }] : [],
  )
}

/** Returns true when any registered driver knows how to handle `repo`. */
export function sourcesRepoSupportsRecovery(repo: string): boolean {
  return sourceDrivers().some((driver) => driver.supportsRepo(repo))
}

/** Returns true when a repo-shaped auth failure can be recovered with another source. */
export function sourcesRepoHasAuthFailure(repo: string, error: unknown): boolean {
  return sourceDrivers().some((driver) => driver.supportsRepo(repo) && driver.isAuthFailure(error))
}

/** Runs the selected source-driver setup flow and returns the created source name, if any. */
export async function sourcesRunSetup(
  cfg: Config,
  paths: Paths,
  value: string,
): Promise<string | JibError | null> {
  const driver = sourceDriver(value)
  if (!driver?.setup) {
    return null
  }
  return driver.setup({ config: cfg, logger: loggingCreateLogger('sources'), paths })
}

/** Collects source status rows for the CLI status view. */
export async function sourcesCollectStatuses(cfg: Config, paths: Paths): Promise<SourceStatus[]> {
  const results: SourceStatus[] = []
  for (const [name, source] of Object.entries(cfg.credentials)) {
    if (source.provider === 'docker') {
      const exists = await pathsPathExistsResult(
        join(pathsCredsPath(paths, 'docker', name), 'config.json'),
      )
      results.push({
        name,
        provider: source.provider,
        detail: source.registry,
        hasCredential: exists === true,
      })
      continue
    }
    const driver = sourceDriver(source.provider)
    if (!driver) {
      results.push({
        name,
        provider: source.provider,
        detail: `${source.provider} source`,
        hasCredential: false,
      })
      continue
    }
    const status = await driver.describeStatus(name, source, paths)
    results.push({ name, provider: source.provider, ...status })
  }
  return results
}
