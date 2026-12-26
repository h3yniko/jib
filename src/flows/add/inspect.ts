import { CliError, cliIsDebugEnabled } from '@jib/cli'
import type { App } from '@jib/config'
import {
  type ComposeInspection,
  dockerDiscoverComposeFiles,
  dockerInspectComposeApp,
} from '@jib/docker'
import { type JibError, ValidationError, errorsToJibError } from '@jib/errors'
import { tuiIsInteractive, tuiNote, tuiPromptConfirmResult, tuiPromptStringResult } from '@jib/tui'
import { consola } from 'consola'
import { addCanScaffoldCompose, addScaffoldComposeFromDockerfile } from './compose-scaffold.ts'

/** Inspects compose files, prompting for missing compose input when interactive. */
export async function addInspectCompose(
  draftApp: App,
  workdir: string,
  target: string,
): Promise<ComposeInspection | JibError> {
  let compose = draftApp.compose
  for (;;) {
    const inspection = dockerInspectComposeApp(workdir, compose)
    if (!(inspection instanceof Error)) {
      if (cliIsDebugEnabled()) {
        consola.info(`compose files: ${inspection.composeFiles.join(', ')}`)
        consola.info(`services: ${inspection.services.map((service) => service.name).join(', ')}`)
      }
      return inspection
    }
    const nextCompose = await promptComposePaths(inspection, workdir, compose, target)
    if (nextCompose instanceof Error) {
      return nextCompose
    }
    compose = nextCompose
  }
}

/** Resolves a failed inspection through the interactive compose-file recovery flow. */
async function promptComposePaths(
  error: JibError,
  workdir: string,
  compose: string[] | undefined,
  target: string,
): Promise<string[] | JibError> {
  if (!(error instanceof ValidationError) || !tuiIsInteractive()) {
    return handleComposeError(error, workdir, compose)
  }

  tuiNote(composeNotFoundMessage(workdir, compose), 'Compose file')
  if ((!compose || compose.length === 0) && addCanScaffoldCompose(workdir)) {
    const confirm = await tuiPromptConfirmResult({
      message: 'Generate a minimal managed Compose file from the repo Dockerfile?',
      initialValue: true,
    })
    if (confirm instanceof Error) {
      return confirm
    }
    if (confirm) {
      const generated = addScaffoldComposeFromDockerfile(workdir, target)
      if (generated instanceof Error) {
        return generated
      }
      if (generated) {
        return [generated]
      }
    }
  }
  const input = await tuiPromptStringResult({
    message: 'Compose file(s) relative to the repo (comma-separated)',
    placeholder: 'docker-compose.yml',
    ...(compose ? { initialValue: compose.join(',') } : {}),
  })
  if (input instanceof Error) {
    return input
  }
  return input
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
}

/** Converts a compose inspection failure to the command-facing error shape. */
function handleComposeError(
  error: unknown,
  workdir: string,
  compose: string[] | undefined,
): JibError {
  if (error instanceof ValidationError) {
    if (!compose || compose.length === 0) {
      return new CliError('compose_inspection_failed', composeNotFoundMessage(workdir), {
        hint: 'add a compose file to the repo root, rerun with --compose <file>, or rerun interactively to generate one from Dockerfile',
      })
    }
    return new CliError('compose_inspection_failed', error.message, {
      hint: 'fix --compose and retry, or rerun with interactive prompts enabled',
    })
  }
  return errorsToJibError(error)
}

/** Describes the compose files searched and any likely alternatives found. */
function composeNotFoundMessage(workdir: string, compose?: string[]): string {
  const searched = compose?.length
    ? compose
    : ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']
  const discovered = dockerDiscoverComposeFiles(workdir)
  const lines = [
    'Jib could not find a compose file in the repo.',
    `Looked for: ${searched.join(', ')}`,
  ]
  if (discovered.length > 0) {
    lines.push(`Detected compose-like files: ${discovered.join(', ')}`)
  }
  return lines.join('\n')
}
