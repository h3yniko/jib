import { existsSync, readFileSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { configLoad, configWrite } from '@jib/config'
import { InternalError, type JibError } from '@jib/errors'
import { type Paths, pathsCredsPath, pathsEnsureCredsDirResult } from '@jib/paths'
import { $ } from '@/libs/shell'
import { cloudflaredReady, cloudflaredDocker, CLOUDFLARED_PRIMARY } from './runtime.ts'
import { CLOUDFLARED_SERVICE_NAME } from './templates.ts'
import { cloudflaredExtractTunnelToken } from './token.ts'

/** Returns the env-file path that stores the tunnel token for cloudflared. */
export function cloudflaredTunnelTokenPath(paths: Paths): string {
  return pathsCredsPath(paths, 'cloudflare', 'tunnel.env')
}

/** Only a non-empty assignment is a reusable credential. */
export function cloudflaredReadToken(paths: Paths): string | undefined | InternalError {
  const path = cloudflaredTunnelTokenPath(paths)
  if (!existsSync(path)) {
    return undefined
  }
  try {
    return /^TUNNEL_TOKEN=([^\s]+)$/m.exec(readFileSync(path, 'utf8'))?.[1]
  } catch (cause) {
    return new InternalError('Cannot read the managed tunnel token', { cause })
  }
}

export function cloudflaredHasTunnelToken(paths: Paths) {
  return typeof cloudflaredReadToken(paths) === 'string'
}

/** Persists the normalized tunnel token, or returns a typed write error. */
export async function cloudflaredSaveTunnelToken(
  paths: Paths,
  raw: string,
): Promise<boolean | InternalError> {
  const token = cloudflaredExtractTunnelToken(raw)
  if (!token || /\s/.test(token)) {
    return false
  }

  try {
    const path = cloudflaredTunnelTokenPath(paths)
    const ensured = await pathsEnsureCredsDirResult(paths, 'cloudflare')
    if (ensured instanceof Error) {
      return new InternalError(`write tunnel token: ${ensured.message}`, { cause: ensured })
    }
    const temp = path + '.' + process.pid + '.tmp'
    try {
      await writeFile(temp, `TUNNEL_TOKEN=${token}\n`, { mode: 0o640, flag: 'wx' })
      await rename(temp, path)
    } finally {
      await rm(temp, { force: true }).catch(() => undefined)
    }
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return new InternalError(`write tunnel token: ${message}`, { cause: error })
  }
}

/** Persists cloudflared as an enabled host capability after successful setup. */
export async function cloudflaredEnableConfig(paths: Paths): Promise<undefined | JibError> {
  const config = await configLoad(paths.configFile)
  if (config instanceof Error) {
    return config
  }
  if (config.modules.cloudflared === true) {
    return undefined
  }
  return configWrite(paths.configFile, {
    ...config,
    modules: { ...config.modules, cloudflared: true },
  })
}

/** The systemd oneshot may already be active. Reconcile the actual container too. */
export async function cloudflaredEnableService(
  paths: Paths,
  replace: boolean,
  deps = {
    enable: async () =>
      (await $`sudo systemctl enable --now ${CLOUDFLARED_SERVICE_NAME}`).exitCode === 0,
    run: cloudflaredDocker,
    ready: cloudflaredReady,
  },
): Promise<InternalError | undefined> {
  try {
    if (!(await deps.enable())) {
      return new InternalError('Could not enable the cloudflared unit')
    }
    if (!replace && (await deps.ready(CLOUDFLARED_PRIMARY, undefined, 1))) {
      return
    }
    const file = join(paths.cloudflaredDir, 'docker-compose.yml')
    if (
      !(await deps.run([
        'compose',
        '-f',
        file,
        'up',
        '-d',
        ...(replace ? ['--force-recreate'] : []),
        'cloudflared',
      ]))
    ) {
      return new InternalError('Could not apply the tunnel configuration')
    }
    if (!(await deps.ready(CLOUDFLARED_PRIMARY))) {
      return new InternalError('Cloudflare Tunnel did not become ready')
    }
  } catch (cause) {
    return new InternalError('Cloudflare Tunnel startup failed', { cause })
  }
}
