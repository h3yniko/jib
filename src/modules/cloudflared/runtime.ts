import { setTimeout as delay } from 'node:timers/promises'
import { $ } from '@/libs/shell'
export const CLOUDFLARED_PRIMARY = 'jib-cloudflared-cloudflared-1'
export const CLOUDFLARED_IMAGE = 'cloudflare/cloudflared:latest'

export async function cloudflaredVersion(name?: string) {
  const result = name
    ? await $`docker exec ${name} cloudflared --version`
    : await $`docker run --rm --network none ${CLOUDFLARED_IMAGE} --version`
  if (result.exitCode === 0) {
    return /cloudflared version (\d+\.\d+\.\d+)\b/.exec(result.stdout)?.[1]
  }
}

// Host networking assigns each replica a different metrics port.
export async function cloudflaredReady(name: string, expected?: string, attempts = 30) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) {
      await delay(1000)
    }
    // An older tunnel's startup line can be far outside the most recent log entries.
    // Limit discovery to the current process so a restart cannot select an old metrics port.
    const docker = $({ timeout: '5s' })
    const inspect =
      await docker`docker inspect --format '{{if .State.Running}}{{.State.StartedAt}}{{end}}' ${name}`
    const start = inspect.stdout.trim()
    if (inspect.exitCode !== 0 || !Number.isFinite(Date.parse(start))) {
      return false
    }
    const until = new Date(Date.parse(start) + 90000).toISOString()
    const logs = await docker`docker logs --since ${start} --until ${until} ${name} 2>&1`
    if (logs.exitCode !== 0) {
      return false
    }
    const port = /Starting metrics server on [^ ]+:(\d+)\/metrics/.exec(logs.stdout)?.[1]
    if (!port) {
      continue
    }
    if (!logs.stdout.includes('Registered tunnel connection')) {
      const recent = await docker`docker logs --since ${start} --tail 200 ${name} 2>&1`
      if (recent.exitCode !== 0 || !recent.stdout.includes('Registered tunnel connection')) {
        continue
      }
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/ready`, {
        signal: AbortSignal.timeout(1000),
        redirect: 'error',
      })
      if (response.status === 200 && (!expected || (await cloudflaredVersion(name)) === expected)) {
        return true
      }
    } catch {
      // Metrics may still be starting.
    }
  }
  return false
}

export async function cloudflaredDocker(args: string[]) {
  return (await $`docker ${args}`).exitCode === 0
}
