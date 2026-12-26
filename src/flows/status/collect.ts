import type { Config } from '@jib/config'
import { dockerCollectContainerStatus, type DockerContainerStatus } from '@jib/docker'
import type { Paths } from '@jib/paths'
import { stateEmpty, stateLoad } from '@jib/state'
import { $ } from '@/libs/shell'

export interface ServiceStatus {
  name: string
  active: boolean
  status: string
}

export type ContainerStatus = DockerContainerStatus

export interface AppStatus {
  name: string
  sha: string
  lastDeploy: string
  lastDeployStatus: string
  containers: ContainerStatus[]
  containerError?: string
  missingServices: string[]
  stateUnavailable: boolean
  domains: {
    host: string
    port?: number | undefined
    host_port?: number | undefined
    service?: string | undefined
  }[]
}

const WATCHER_SERVICE = 'jib-watcher'
const CLOUDFLARED_SERVICE = 'jib-cloudflared'

/** Returns the systemd units managed by the status screen. */
export function statusManagedServiceNames(hasCloudflared: boolean): string[] {
  return hasCloudflared ? [WATCHER_SERVICE, CLOUDFLARED_SERVICE] : [WATCHER_SERVICE]
}

/** Reads `systemctl is-active` for the managed units and normalizes the result. */
export async function statusCollectServices(hasCloudflared: boolean): Promise<ServiceStatus[]> {
  return Promise.all(statusManagedServiceNames(hasCloudflared).map(checkUnit))
}

/** Normalizes `systemctl is-active` output into a stable display string. */
export function statusNormalizeUnitStatus(output: string, exitCode: number): string {
  const raw = output.trim()
  if (!raw) {
    return exitCode === 0 ? 'unknown' : 'unavailable'
  }
  const firstLine = raw.split('\n', 1)[0]?.trim() ?? ''
  return /^[a-z-]+$/.test(firstLine) ? firstLine : 'unavailable'
}

async function checkUnit(name: string): Promise<ServiceStatus> {
  try {
    const result = await $`systemctl is-active ${name}`
    const output = result.stdout || result.stderr
    const status = statusNormalizeUnitStatus(output, result.exitCode ?? 1)
    return { name, active: status === 'active', status }
  } catch {
    return { name, active: false, status: 'unavailable' }
  }
}

/** A damaged state file must not hide Docker observations or other apps. */
export async function statusCollectApps(
  cfg: Config,
  paths: Paths,
  collect = dockerCollectContainerStatus,
): Promise<AppStatus[]> {
  const results: AppStatus[] = []
  for (const [name, app] of Object.entries(cfg.apps)) {
    const loaded = await stateLoad(paths.stateDir, name)
    const state = loaded instanceof Error ? stateEmpty(name) : loaded
    const containers = await collect(name)
    const observed = new Set(
      containers instanceof Error ? [] : containers.map((row) => row.service),
    )
    results.push({
      stateUnavailable: loaded instanceof Error,
      missingServices:
        containers instanceof Error
          ? []
          : state.services.filter((service) => !observed.has(service)),
      name,
      sha: state.deployed_sha,
      lastDeploy: state.last_deploy,
      lastDeployStatus: state.last_deploy_status,
      containers: containers instanceof Error ? [] : containers,
      ...(containers instanceof Error ? { containerError: containers.message } : {}),
      domains: app.domains.map(({ host, service, port }) => {
        const route = state.routes.find((item) => item.host === host)
        return route ?? { host, service, port }
      }),
    })
  }
  return results
}
