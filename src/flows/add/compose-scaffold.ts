import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { InternalError } from '@jib/errors'

/** Returns whether a repo has the Dockerfile needed to scaffold a compose file. */
export function addCanScaffoldCompose(workdir: string): boolean {
  return existsSync(join(workdir, 'Dockerfile'))
}

/** Creates a minimal generated compose file from the repo Dockerfile when one is available. */
export function addScaffoldComposeFromDockerfile(
  workdir: string,
  target: string,
): string | InternalError | undefined {
  if (!addCanScaffoldCompose(workdir)) {
    return undefined
  }
  try {
    const dockerfile = readFileSync(join(workdir, 'Dockerfile'), 'utf8')
    mkdirSync(dirname(target), { recursive: true, mode: 0o750 })
    writeFileSync(target, addRenderGeneratedCompose(addParseDockerfileExpose(dockerfile)), {
      flag: 'wx',
      mode: 0o640,
    })
    return target
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return new InternalError(`scaffold compose file: ${message}`, { cause: error })
  }
}

/** Extracts the first exposed TCP port from Dockerfile text. */
export function addParseDockerfileExpose(dockerfile: string): number | undefined {
  for (const rawLine of dockerfile.split('\n')) {
    const line = rawLine.trim()
    if (!/^EXPOSE\s+/i.test(line)) {
      continue
    }
    const value = line.replace(/^EXPOSE\s+/i, '').split(/\s+/)[0] ?? ''
    const port = Number.parseInt(value.split('/')[0] ?? '', 10)
    if (Number.isInteger(port) && port > 0) {
      return port
    }
  }
  return undefined
}

/** Renders the minimal compose document used for a Dockerfile-only app. */
export function addRenderGeneratedCompose(containerPort?: number): string {
  const lines = ['services:', '  app:', '    build:', '      context: .']
  if (containerPort) {
    lines.push('    expose:', `      - "${containerPort}"`)
  }
  return `${lines.join('\n')}\n`
}
