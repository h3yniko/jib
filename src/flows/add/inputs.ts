import { cliCreateMissingInputError } from '@jib/cli'
import {
  type App,
  ImageRefSchema,
  type ParsedDomain,
  configParseDomain,
  configToArray,
  configValidateRepo,
} from '@jib/config'
import { type JibError, ValidationError } from '@jib/errors'
import {
  tuiIsInteractive,
  tuiPromptSelectResult,
  tuiPromptStringOptionalResult,
  tuiPromptStringResult,
} from '@jib/tui'
import { addMergeConfigEntries } from './config-entries.ts'
import { addParseEnvEntry, addSplitCommaValues } from './guided.ts'
import type { AddInputs, ConfigEntry } from './types.ts'

const APP_NAME_RE = /^[a-z0-9][a-z0-9-]*$/

/** Resolves and validates the target app name for `jib add`. */
export async function addResolveAppName(
  app: string | undefined,
  existingApps: Record<string, App>,
): Promise<string | JibError> {
  let value = app
  if (!value) {
    if (!tuiIsInteractive()) {
      return cliCreateMissingInputError('missing required input for jib add', [
        { field: 'app', message: 'provide <app> or rerun with interactive prompts enabled' },
      ])
    }
    const prompted = await tuiPromptStringResult({ message: 'App name', placeholder: 'my-app' })
    if (prompted instanceof Error) {
      return prompted
    }
    value = prompted
  }

  if (!APP_NAME_RE.test(value)) {
    return new ValidationError(`app name "${value}" must match ${APP_NAME_RE}`)
  }
  if (existingApps[value]) {
    return new ValidationError(`app "${value}" already exists in config`)
  }
  return value
}

/** Collects and validates the add-flow inputs from argv and optional prompts. */
export async function addGatherInputs(args: {
  repo?: string
  ingress?: string
  compose?: string
  domain?: string | string[]
  env?: string | string[]
  image?: string
  persist?: string | string[]
}): Promise<AddInputs | JibError> {
  const source = await chooseSource(args)
  if (source instanceof Error) {
    return source
  }
  const { image } = source
  const ingressDefault = args.ingress ?? 'direct'
  const composeRaw = args.compose ? addSplitCommaValues(args.compose) : undefined
  let persistPaths = configToArray(args.persist).flatMap(addSplitCommaValues)
  if (persistPaths.length && (!image || composeRaw)) {
    return new ValidationError('--persist requires --image without --compose')
  }
  if (image && !composeRaw && !persistPaths.length && tuiIsInteractive()) {
    const raw = await tuiPromptStringOptionalResult({
      message: 'Persistent paths (comma-separated, blank for none)',
      placeholder: '/data',
    })
    if (raw instanceof Error) {
      return raw
    }
    persistPaths = addSplitCommaValues(raw)
  }
  if (persistPaths.some((path) => !/^\/[\w./-]+$/.test(path))) {
    return new ValidationError('Expected absolute container paths in --persist')
  }
  const parsedDomains = parseDomains(configToArray(args.domain), ingressDefault)
  if (parsedDomains instanceof Error) {
    return parsedDomains
  }
  const entries: ConfigEntry[] = []
  for (const pair of configToArray(args.env)) {
    const entry = addParseEnvEntry(pair)
    if (entry instanceof Error) {
      return new ValidationError('invalid --env input, expected KEY=VALUE')
    }
    entries.push(entry)
  }
  const configEntries = addMergeConfigEntries(entries)
  if (configEntries instanceof Error) {
    return configEntries
  }
  return {
    ...source,
    persistPaths,
    ingressDefault,
    ...(composeRaw ? { composeRaw } : {}),
    parsedDomains,
    configEntries,
  }
}

function parseDomains(
  rawDomains: string[],
  ingressDefault: string,
): ParsedDomain[] | ValidationError {
  const parsed: ParsedDomain[] = []
  for (const domain of rawDomains) {
    const result = configParseDomain(domain, ingressDefault)
    if (result instanceof Error) {
      return new ValidationError(result.message)
    }
    parsed.push(result)
  }
  return parsed
}

async function chooseSource(args: {
  image?: string
  repo?: string
}): Promise<{ image: string; repo?: never } | { repo: string; image?: never } | JibError> {
  let { repo, image } = args
  if (repo !== undefined && image !== undefined) {
    return new ValidationError('Choose either --repo or --image')
  }
  if (!repo && !image) {
    if (!tuiIsInteractive()) {
      return cliCreateMissingInputError('missing app source', [
        { field: 'source', message: 'provide --repo or --image' },
      ])
    }
    const kind = await tuiPromptSelectResult({
      message: 'Deploy from',
      options: [
        { value: 'repo', label: 'Git repository' },
        { value: 'image', label: 'Docker image' },
      ],
    })
    if (kind instanceof Error) {
      return kind
    }
    const value = await tuiPromptStringResult({
      message: kind === 'repo' ? 'Git owner/name or URL' : 'Container image',
    })
    if (value instanceof Error) {
      return value
    }
    if (kind === 'repo') {
      repo = value
    } else {
      image = value
    }
  }
  if (image !== undefined) {
    if (!ImageRefSchema.safeParse(image).success) {
      return new ValidationError('Invalid --image reference')
    }
    return { image }
  } else {
    if (!repo) {
      return new ValidationError('Expected a Git repository')
    }
    const github = repo.match(
      /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/,
    )
    repo = github?.[1] ?? repo
    const error = configValidateRepo(repo)
    if (error) {
      return new ValidationError('--repo ' + error)
    }
  }
  return { repo }
}
