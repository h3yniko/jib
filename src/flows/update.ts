import { join } from 'node:path'
import { InternalError } from '@jib/errors'
import { pathsGetPaths, pathsPathExistsResult } from '@jib/paths'
import { tuiPromptConfirmResult } from '@jib/tui'
import { consola } from 'consola'
import { cloudflaredCheckUpdate, cloudflaredUpgrade } from '@/modules/cloudflared/upgrade.ts'
import { packagesCheck, packagesInstall, packagesRefresh } from '@/modules/update/packages.ts'
import pkg from '../../package.json' with { type: 'json' }

async function checkJib() {
  try {
    const response = await fetch('https://registry.npmjs.org/deployjib/latest', {
      signal: AbortSignal.timeout(8000),
    })
    const latest = response.ok && ((await response.json()) as { version?: string }).version
    if (typeof latest === 'string') {
      consola.info(`jib ${pkg.version} (npm latest ${latest})`)
      return
    }
  } catch (cause) {
    return new InternalError('Cannot check deployjib on npm', { cause })
  }
  return new InternalError('Cannot read deployjib version from npm')
}

const defaults = {
  managed: pathsPathExistsResult,
  checkJib,
  packagesCheck,
  packagesRefresh,
  packagesInstall,
  cloudflaredCheckUpdate,
  cloudflaredUpgrade,
  confirm: tuiPromptConfirmResult,
}

export async function updateMaintenance(
  options: { check: boolean; prompt: boolean },
  deps = defaults,
) {
  const errors: Error[] = []
  if (options.check) {
    const error = await deps.checkJib()
    if (error) {
      errors.push(error)
    }
  }
  const offers: {
    label: string
    warning: string
    install: () => Promise<InternalError | undefined>
  }[] = []
  const paths = pathsGetPaths()
  if (process.platform === 'linux') {
    const file = join(paths.cloudflaredDir, 'docker-compose.yml')
    const managed = await deps.managed(file)
    if (managed instanceof Error) {
      errors.push(managed)
    } else if (managed) {
      const tunnel = await deps.cloudflaredCheckUpdate()
      if (tunnel instanceof Error) {
        errors.push(tunnel)
      } else if (tunnel.candidate.localeCompare(tunnel.current, 'en', { numeric: true }) > 0) {
        offers.push({
          label: `cloudflared ${tunnel.current} → ${tunnel.candidate}`,
          warning: 'Long-lived connections may reconnect. ',
          install: () => deps.cloudflaredUpgrade(file, tunnel.candidate),
        })
      } else {
        consola.info(`cloudflared ${tunnel.current} is current`)
      }
    }

    const refresh = !options.check && options.prompt
    const refreshError = refresh ? await deps.packagesRefresh() : undefined
    const apt = refreshError ?? (await deps.packagesCheck())
    if (apt instanceof Error) {
      errors.push(apt)
    } else {
      if (!refresh) {
        consola.info('Using cached apt indexes. Run apt-get update to refresh them.')
      }
      if (!apt.updates.length) {
        consola.info('No pending nginx, Docker Engine or Compose package updates in apt.')
      }
      if (apt.security.length) {
        consola.info(
          `Other security updates: ${apt.security.length}. Review with apt list --upgradable.`,
        )
      }
      for (const item of apt.updates) {
        offers.push({
          label: `${item.name} ${item.current} → ${item.candidate}`,
          warning:
            item.name === 'docker-ce'
              ? 'Docker may restart and interrupt running containers. '
              : '',
          install: () => deps.packagesInstall(item),
        })
      }
    }
  }
  for (const error of errors) {
    consola.warn(error.message)
  }
  for (const offer of offers) {
    consola.info(offer.label)
  }
  if (options.check) {
    return errors.length ? new InternalError('Some update checks failed') : undefined
  }
  if (!options.prompt) {
    return
  }
  for (const offer of offers) {
    const accepted = await deps.confirm({
      message: offer.warning + 'Install ' + offer.label + '?',
      initialValue: false,
    })
    if (accepted instanceof Error) {
      return accepted
    }
    if (accepted) {
      const failure = await offer.install()
      if (failure) {
        return failure
      }
      consola.success(offer.label)
    }
  }
}
