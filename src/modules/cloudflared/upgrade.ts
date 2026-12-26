import { InternalError } from '@jib/errors'
import {
  CLOUDFLARED_PRIMARY as primary,
  CLOUDFLARED_IMAGE as image,
  cloudflaredReady as ready,
  cloudflaredDocker as docker,
  cloudflaredVersion as version,
} from './runtime.ts'
const replica = 'jib-cloudflared-upgrade'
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
