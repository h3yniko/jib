import { setTimeout as delay } from 'node:timers/promises'
import { InternalError } from '@jib/errors'
import { $ } from '@/libs/shell'

const primary = 'jib-cloudflared-cloudflared-1'
const replica = 'jib-cloudflared-upgrade'
const image = 'cloudflare/cloudflared:latest'

async function version(name?: string) {
  const result = name
    ? await $`docker exec ${name} cloudflared --version`
    : await $`docker run --rm --network none ${image} --version`
  if (result.exitCode === 0) {
    return /cloudflared version (\d+\.\d+\.\d+)\b/.exec(result.stdout)?.[1]
  }
}

export async function cloudflaredCheckUpdate() {
  const current = await version(primary)
  if (!current) {
    return new InternalError(
      'Cannot read the running Jib tunnel version. Check Docker access and tunnel status.',
    )
  }
  try {
    const response = await fetch(
      'https://api.github.com/repos/cloudflare/cloudflared/releases/latest',
      { signal: AbortSignal.timeout(8000) },
    )
    const candidate = response.ok && ((await response.json()) as { tag_name?: string }).tag_name
    if (typeof candidate === 'string' && /^\d+\.\d+\.\d+$/.test(candidate)) {
      return { current, candidate }
    }
  } catch (cause) {
    return new InternalError('Cloudflare release lookup failed', { cause })
  }
  return new InternalError('Cloudflare release version unavailable')
}

// Host networking assigns each replica a different metrics port.
async function ready(name: string, expected: string) {
  for (let attempt = 0; attempt < 30; attempt++) {
    await delay(1000)
    const logs = await $`docker logs --tail 200 ${name} 2>&1`
    const port = /Starting metrics server on [^ ]+:(\d+)\/metrics/.exec(logs.stdout)?.[1]
    if (!port || !logs.stdout.includes('Registered tunnel connection')) {
      continue
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/ready`, {
        signal: AbortSignal.timeout(1000),
        redirect: 'error',
      })
      if (response.status === 200 && (await version(name)) === expected) {
        return true
      }
    } catch {
      // Metrics may still be starting.
    }
  }
  return false
}

async function docker(args: string[]) {
  return (await $`docker ${args}`).exitCode === 0
}

export async function cloudflaredUpgrade(
  file: string,
  candidate: string,
  deps = { run: docker, ready, version },
) {
  const compose = ['compose', '-f', file]
  const { run } = deps
  if (!(await run(['pull', image]))) {
    return new InternalError('Could not pull cloudflared')
  }
  if ((await deps.version()) !== candidate) {
    return new InternalError(
      `Docker latest does not confirm cloudflared ${candidate}. Running tunnel unchanged.`,
    )
  }
  if (
    !(await run([...compose, 'run', '-d', '--rm', '--no-deps', '--name', replica, 'cloudflared']))
  ) {
    return new InternalError(`Could not start ${replica}. Check for an existing recovery replica.`)
  }
  if (!(await deps.ready(replica, candidate))) {
    const stopped = await run(['stop', '-t', '40', replica])
    return new InternalError(
      `Replica did not confirm version ${candidate} and readiness. Original untouched.${stopped ? '' : ' Check ' + replica + '.'}`,
    )
  }
  if (
    !(await run([
      ...compose,
      'up',
      '-d',
      '--no-deps',
      '--pull',
      'never',
      '--timeout',
      '40',
      'cloudflared',
    ])) ||
    !(await deps.ready(primary, candidate))
  ) {
    return new InternalError(
      `Primary tunnel unverified. Left ${replica} running. Verify the primary before running docker stop -t 40 ${replica}.`,
    )
  }
  if (!(await run(['stop', '-t', '40', replica]))) {
    return new InternalError(`Tunnel upgraded but could not stop ${replica}`)
  }
}
