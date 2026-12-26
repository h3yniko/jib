import { mkdir, writeFile } from 'node:fs/promises'
import { InternalError } from '@jib/errors'
import { type Paths, pathsManagedComposePath } from '@jib/paths'

/** Also support image-only entries written directly to config.yml. Never replace volume definitions. */
export async function dockerPrepareImage(
  paths: Paths,
  name: string,
  image: string,
  workdir: string,
) {
  try {
    await mkdir(workdir, { recursive: true, mode: 0o750 })
    await mkdir(paths.composeDir, { recursive: true, mode: 0o750 })
    await writeFile(pathsManagedComposePath(paths, name), dockerRenderImageCompose(image, []), {
      flag: 'wx',
      mode: 0o640,
    })
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') {
      return new InternalError('Could not prepare image for ' + name, { cause })
    }
  }
}

/** Renders a one-service compose file for a container image and requested persistent paths. */
export function dockerRenderImageCompose(image: string, persistPaths: string[]): string {
  const lines = [
    'services:',
    '  app:',
    `    image: ${JSON.stringify(image)}`,
    '    restart: unless-stopped',
  ]
  if (persistPaths.length > 0) {
    lines.push('    volumes:')
    for (const [index, path] of persistPaths.entries()) {
      lines.push(`      - app-data-${index + 1}:${path}`)
    }
    lines.push('volumes:')
    for (const [index] of persistPaths.entries()) {
      lines.push(`  app-data-${index + 1}: {}`)
    }
  }
  return `${lines.join('\n')}\n`
}
