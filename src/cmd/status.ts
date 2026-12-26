import { configLoadAppContext } from '@jib/config'
import { InternalError } from '@jib/errors'
import { pathsGetPaths } from '@jib/paths'
import type { SourceStatus } from '@jib/sources'
import type { CommandModule } from 'yargs'
import { statusCollectApps, type AppStatus, type ServiceStatus } from '@/flows/status/collect.ts'
import { statusCollectSnapshot, statusAppHealthy } from '@/flows/status/report.ts'
import { machineFormatStatus, machineWarnings } from '@/modules/machine/status.ts'
import { notificationsStatus, notificationsSnapshot } from '@/modules/notifications/service.ts'
import { cmdCreateHandler, cmdJsonOptions, cmdWriteJson } from './handler.ts'

/** Renders a human-readable relative time for the status screen. */
function timeAgo(iso: string): string {
  if (!iso) {
    return ''
  }
  const ms = Date.now() - new Date(iso).getTime()
  if (ms < 60_000) {
    return 'just now'
  }
  const mins = Math.floor(ms / 60_000)
  if (mins < 60) {
    return `${mins}m ago`
  }
  const hours = Math.floor(mins / 60)
  if (hours < 24) {
    return `${hours}h ago`
  }
  return `${Math.floor(hours / 24)}d ago`
}

/** Writes a single line to stdout for the text status view. */
function printLine(line = ''): void {
  process.stdout.write(`${line}\n`)
}

/** Prints the systemd-level services section in text mode. */
function printServices(services: ServiceStatus[]): void {
  printLine('services')
  for (const service of services) {
    const icon = service.active ? '✅' : '⚠️'
    printLine(`  ${icon} ${service.name.padEnd(18)} ${service.status}`)
  }
}

/** Prints the configured sources section in text mode. */
function printSources(sources: SourceStatus[]): void {
  if (sources.length === 0) {
    printLine()
    printLine('credentials  (none)')
    return
  }
  printLine()
  printLine('credentials')
  for (const source of sources) {
    const warn = source.hasCredential ? '' : '  ⚠️ credential missing'
    printLine(`  ${source.name.padEnd(18)} ${source.detail}${warn}`)
  }
}

/** Prints the app deployment overview in text mode. */
function printApps(apps: AppStatus[]): void {
  if (apps.length === 0) {
    printLine()
    printLine('apps  (none)')
    return
  }
  printLine()
  printLine('apps')
  apps.forEach((app, index) => {
    if (index > 0) {
      printLine()
    }
    printLine(`  ${statusAppHealthy(app) ? '✅' : '⚠️'} ${app.name}`)
    if (app.stateUnavailable) {
      printLine('    deployment state unavailable')
    } else {
      const revision = /^[a-f0-9]{40,64}$/i.test(app.sha) ? app.sha.slice(0, 7) : app.sha
      printLine(`    deployed: ${revision || 'never deployed'}`)
      if (app.lastDeploy) {
        printLine(`    last attempt: ${app.lastDeployStatus}  ${timeAgo(app.lastDeploy)}`)
      }
    }
    for (const missing of app.missingServices) {
      printLine(`    service:  ${missing.padEnd(16)} missing`)
    }
    if (app.containerError) {
      printLine(`    containers: unknown (${app.containerError})`)
    } else if (app.containers.length === 0) {
      printLine('    containers: none')
    }
    for (const container of app.containers) {
      printLine(
        `    service:  ${container.service.padEnd(16)} ${container.state}  ${container.status}`,
      )
    }
    if (app.domains.length > 0) {
      for (const domain of app.domains) {
        printLine(`    ingress:  ${domain.host} -> :${domain.host_port ?? '?'}`)
      }
    }
  })
}

const cliStatusCommand = {
  command: 'status [app]',
  builder: cmdJsonOptions,
  describe: 'Show machine resources, services, credentials, apps, and notifications',
  handler: cmdCreateHandler<{ app?: string; json?: boolean }>(statusRunCommand),
} satisfies CommandModule

/** Collects status data and writes the text status view. */
function appJson(app: AppStatus) {
  return {
    name: app.name,
    healthy: statusAppHealthy(app),
    revision: app.sha,
    last_deploy: app.lastDeploy,
    last_deploy_status: app.lastDeployStatus,
    services: app.containers.map((container) => ({
      name: container.service,
      state: container.state,
      health: container.health ?? null,
      completed_job: container.completedJob,
    })),
    domains: app.domains,
    missing_services: app.missingServices,
    container_error: app.containerError,
    state_unavailable: app.stateUnavailable,
  }
}

async function statusRunCommand(args: { app?: string; json?: boolean }) {
  if (args.app !== undefined) {
    const name = String(args.app)
    const loaded = await configLoadAppContext(name)
    if (loaded instanceof Error) {
      return loaded
    }
    const { cfg, paths } = loaded
    const apps = await statusCollectApps({ ...cfg, apps: { [name]: cfg.apps[name]! } }, paths)
    if (args.json) {
      return cmdWriteJson(appJson(apps[0]!))
    }
    printApps(apps)
    return apps[0]!.stateUnavailable
      ? new InternalError('Could not read deployment state for ' + name)
      : undefined
  }
  const ctx = { paths: pathsGetPaths() }
  const [snapshot, notifications] = await Promise.all([
    statusCollectSnapshot(ctx),
    args.json ? notificationsSnapshot(ctx) : notificationsStatus(ctx),
  ])
  if (snapshot instanceof Error) {
    return snapshot
  }
  const { machine, services, sources, apps } = snapshot
  if (args.json) {
    if (notifications instanceof Error) {
      return notifications
    }
    return cmdWriteJson({
      machine,
      services,
      credentials: sources,
      apps: apps.map(appJson),
      notifications,
    })
  }
  for (const warning of machineWarnings(machine)) {
    printLine(`⚠️ ${warning}`)
  }
  printLine(`machine · ${machine.hostname}`)
  machineFormatStatus(machine).forEach((line) => printLine(`  ${line}`))
  printLine()
  printServices(services)
  printSources(sources)
  printApps(apps)
  printLine()
  if (typeof notifications === 'string') {
    printLine(notifications)
  }
  if (apps.some((app) => app.stateUnavailable)) {
    return new InternalError('Could not read deployment state for all apps.')
  }
  return notifications instanceof Error ? notifications : undefined
}

export default cliStatusCommand
