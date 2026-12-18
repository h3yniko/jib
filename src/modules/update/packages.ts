import { InternalError } from '@jib/errors'
import { ingressWithLock } from '@jib/ingress'
import { pathsGetPaths } from '@jib/paths'
import { $ } from '@/libs/shell'

const checks = {
  nginx: [
    ['nginx', '-t'],
    ['systemctl', 'reload', 'nginx'],
    ['systemctl', 'is-active', '--quiet', 'nginx'],
  ],
  'docker-ce': [
    ['docker', 'info'],
    ['docker', 'compose', 'version'],
  ],
  'docker-compose-plugin': [['docker', 'compose', 'version']],
}

type PackageName = keyof typeof checks
export interface PackageUpdate {
  name: PackageName
  current: string
  candidate: string
}

/** Read the local apt indexes only. Never pass arbitrary package names to apt-get. */
export function packagesParseUpdates(list: string) {
  const updates: PackageUpdate[] = []
  const security = new Set<string>()
  for (const line of list.split('\n')) {
    const match = /^(\S+?)\/([^ ]+) (\S+) \S+ \[upgradable from: (\S+)\]$/.exec(line)
    if (!match) {
      continue
    }
    const [, name, suites, candidate, current] = match
    if (!name || !suites || !candidate || !current) {
      continue
    }
    if (Object.hasOwn(checks, name)) {
      updates.push({ name: name as PackageName, current, candidate })
    } else if (suites.includes('-security')) {
      security.add(name)
    }
  }
  return { updates, security: [...security] }
}

export async function packagesRefresh() {
  // Treat partial mirror failures as failures too. APT otherwise reuses stale indexes.
  const result = await $({ stdio: 'inherit' })`apt-get update --error-on=any`
  if (result.exitCode !== 0) {
    return new InternalError('Could not refresh apt indexes. Skipping package upgrades.')
  }
}

export async function packagesCheck() {
  const result = await $`LC_ALL=C apt list --upgradable`
  if (result.exitCode !== 0) {
    return new InternalError('Cannot read available updates from apt')
  }
  return packagesParseUpdates(result.stdout)
}

async function installedVersion(name: PackageName) {
  const result = await $`dpkg-query -W -f=${'${Version}'} ${name}`
  return result.exitCode === 0 ? result.stdout.trim() : undefined
}

export async function packagesInstall({ name, current, candidate }: PackageUpdate) {
  if ((await installedVersion(name)) !== current) {
    return new InternalError(`${name} changed during the update. Run jib update --check again.`)
  }
  if (name === 'nginx') {
    const error = await ingressWithLock(pathsGetPaths(), async () => {
      if ((await $`nginx -t`).exitCode !== 0) {
        return new InternalError('nginx configuration failed validation before upgrade')
      }
    })
    if (error) {
      return error
    }
  }
  // Keep apt's dependency review and refuse removals.
  const result = await $({
    stdio: 'inherit',
  })`apt-get --only-upgrade --no-remove install ${name + '=' + candidate}`
  if (result.exitCode !== 0) {
    return new InternalError(`apt-get failed to upgrade ${name}`)
  }
  if ((await installedVersion(name)) !== candidate) {
    return new InternalError(`${name} did not reach ${candidate}`)
  }
  const verify = async () => {
    for (const command of checks[name]) {
      if ((await $`${command}`).exitCode !== 0) {
        return new InternalError(`After updating ${name}, ${command.join(' ')} failed`)
      }
    }
  }
  return name === 'nginx' ? ingressWithLock(pathsGetPaths(), verify) : verify()
}
