import { configLoad } from '@jib/config'
import type { Paths } from '@jib/paths'
import { sourcesCollectStatuses } from '@jib/sources'
import {
  machineCollectStatus,
  machineFormatStatus,
  machineWarnings,
} from '@/modules/machine/status.ts'
import { type AppStatus, statusCollectApps, statusCollectServices } from './collect.ts'

/** Collects one host/services/apps snapshot, shared by local status and daily delivery. */
export async function statusCollectSnapshot(ctx: { paths: Paths }) {
  const cfg = await configLoad(ctx.paths.configFile)
  if (cfg instanceof Error) {
    return cfg
  }
  const [machine, services, sources, apps] = await Promise.all([
    machineCollectStatus(ctx),
    statusCollectServices(cfg.cloudflared === true),
    sourcesCollectStatuses(cfg, ctx.paths),
    statusCollectApps(cfg, ctx.paths),
  ])
  return { machine, services, sources, apps }
}

/** Assess services independently of the most recent deployment attempt. */
export function statusAppHealthy(app: AppStatus) {
  return (
    !app.stateUnavailable &&
    !app.missingServices.length &&
    !app.containerError &&
    app.containers.some((container) => container.state === 'running') &&
    app.containers.every(
      (container) =>
        container.completedJob ||
        (container.state === 'running' &&
          (!container.health || container.health === 'healthy') &&
          !/unhealthy|health: starting/i.test(container.status)),
    )
  )
}
export function statusFormatApp(app: AppStatus) {
  const state = app.containerError
    ? 'unknown'
    : app.containers.length === 0
      ? 'no containers'
      : app.containers
          .map((container) => `${container.service}: ${container.state} (${container.status})`)
          .join(', ')
  const details = [state, ...app.missingServices.map((name) => name + ': missing')]
  if (app.stateUnavailable) {
    details.push('deployment state unavailable')
  }
  return `${statusAppHealthy(app) ? '✅' : '⚠️'} ${app.name} — ${details.join(', ')}`
}

/** Produces a concise, plain-text report without claiming running containers are healthy. */
export async function statusCreateDailyReport(ctx: { paths: Paths }, timezone: string) {
  const snapshot = await statusCollectSnapshot(ctx)
  if (snapshot instanceof Error) {
    return snapshot
  }
  const { machine, services, sources, apps } = snapshot
  const lines = [
    `Jib · ${machine.hostname}`,
    `Daily status · ${new Intl.DateTimeFormat('en-GB', { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date())} ${timezone}`,
    '',
    ...machineWarnings(machine).map((warning) => `⚠️ ${warning}`),
    '',
    'Machine',
    ...machineFormatStatus(machine),
    '',
    'Jib services',
    ...services.map(
      (service) => `${service.active ? '✅' : '⚠️'} ${service.name} — ${service.status}`,
    ),
    '',
    'Credentials',
    ...sources.map(
      (source) =>
        `${source.hasCredential ? '✅' : '⚠️'} ${source.name} — credentials ${source.hasCredential ? 'present' : 'missing'}`,
    ),
    ...(sources.length === 0 ? ['(none)'] : []),
    '',
    'Apps',
  ]
  for (const app of apps) {
    lines.push(statusFormatApp(app))
    if (app.lastDeploy) {
      lines.push(`  Last attempt: ${app.lastDeployStatus} · ${app.lastDeploy}`)
    }
  }
  if (!apps.length) {
    lines.push('(none)')
  }
  return lines.join('\n')
}
