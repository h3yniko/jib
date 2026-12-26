import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, mkdir, open, rename, rm, rmdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { InternalError, NotFoundError, ValidationError } from '@jib/errors'

// Approved exception to the ctx convention: pass the secrets directory directly.

export interface AppSecretStatus {
  app: string
  exists: boolean
  path: string
}

export interface MaskedSecretEntry {
  key: string
  masked: string
}

const FILE_MODE = 0o640
const DIR_MODE = 0o2770

/** Splits an env file into mutable lines plus a key-to-line index. */
function parseEnv(content: string): { lines: string[]; entries: Map<string, number> } {
  const lines = content.split('\n')
  const entries = new Map<string, number>()
  for (let index = 0; index < lines.length; index++) {
    const trimmed = lines[index]?.trim() ?? ''
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }
    const eq = trimmed.indexOf('=')
    const key = trimmed
      .slice(0, eq)
      .replace(/^export\s+/, '')
      .trim()
    if (eq > 0 && /^[\w.-]+$/.test(key)) {
      entries.set(key, index)
    }
  }
  return { lines, entries }
}

/** Detects missing-file fs errors that should be treated as absence, not failure. */
function isMissingError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function secretFileError(action: string, path: string, cause: unknown): InternalError {
  const code = cause instanceof Error && 'code' in cause ? cause.code : undefined
  const hint =
    code === 'EACCES' || code === 'EPERM'
      ? ': permission denied. Check jib group membership and run sudo jib migrate for pending permission repairs.'
      : ''
  return new InternalError(`${action} secrets ${path}${hint}`, { cause })
}

/** Reads an env file when present and returns a typed error for other read failures. */
async function readEnvIfPresent(path: string): Promise<string | InternalError | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      return await file.readFile('utf8')
    } finally {
      await file.close()
    }
  } catch (error) {
    if (isMissingError(error)) {
      return undefined
    }
    return secretFileError('reading', path, error)
  }
}

// Replace the file so group members can update a root-owned, group-readable .env.
async function writeSecure(path: string, content: string): Promise<undefined | InternalError> {
  const tmp = `${path}.${randomUUID()}.tmp`
  try {
    const file = await open(tmp, 'wx', FILE_MODE)
    try {
      await file.writeFile(content)
      await file.chmod(FILE_MODE)
    } finally {
      await file.close()
    }
    await rename(tmp, path)
    return
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    return secretFileError('writing', path, error)
  }
}

/** Checks whether an app secrets file exists without treating absence as failure. */
export async function secretsCheckApp(
  secretsDir: string,
  app: string,
): Promise<AppSecretStatus | InternalError> {
  const path = join(secretsDir, app, '.env')
  try {
    await stat(path)
    return { app, exists: true, path }
  } catch (error) {
    if (isMissingError(error)) {
      return { app, exists: false, path }
    }
    return secretFileError('checking', path, error)
  }
}

/** Reads one app secrets file and returns masked key previews for display. */
export async function secretsReadMasked(
  secretsDir: string,
  app: string,
): Promise<MaskedSecretEntry[] | InternalError | NotFoundError> {
  const path = join(secretsDir, app, '.env')
  const content = await readEnvIfPresent(path)
  if (content instanceof Error) {
    return content
  }
  if (content === undefined) {
    return new NotFoundError(`secrets ${path} not found`)
  }
  const { lines, entries } = parseEnv(content)
  return [...entries.entries()].map(([key, idx]) => {
    const line = lines[idx] ?? ''
    const eq = line.indexOf('=')
    const val = eq >= 0 ? line.slice(eq + 1) : ''
    const visible = val.length >= 3 ? val.slice(0, 3) : ''
    return { key, masked: `${visible}***` }
  })
}

function assignment(key: string, value: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    return new ValidationError('Expected a valid environment variable name')
  }
  if (/[\r\n]/.test(value) || value.includes('\0')) {
    return new ValidationError('Environment values must be one line without NUL characters')
  }
  // Protect spaces and comments. Compose expands $$ to a literal dollar.
  const literal = /^[\w./:@%+=,-]*$/.test(value)
    ? value
    : JSON.stringify(value).replaceAll('$', () => '$$')
  return `${key}=${literal}`
}

/** Add publishes a complete file before publishing the app. Never adopt a concurrent writer's directory. */
export async function secretsCreateApp(
  secretsDir: string,
  app: string,
  entries: readonly { key: string; value: string }[],
) {
  if (!entries.length) {
    return
  }
  const lines: string[] = []
  for (const { key, value } of entries) {
    const line = assignment(key, value)
    if (line instanceof Error) {
      return line
    }
    lines.push(line)
  }
  const dir = join(secretsDir, app)
  try {
    await mkdir(secretsDir, { recursive: true, mode: DIR_MODE })
    await mkdir(dir, { mode: DIR_MODE })
  } catch (cause) {
    return secretFileError('creating', dir, cause)
  }
  try {
    await chmod(dir, DIR_MODE)
    const error = await writeSecure(join(dir, '.env'), lines.join('\n') + '\n')
    if (error) {
      await rmdir(dir).catch(() => undefined)
    }
    return error
  } catch (cause) {
    await rmdir(dir).catch(() => undefined)
    return secretFileError('creating', dir, cause)
  }
}

/** Inserts or updates one secret key in an app env file. */
export async function secretsUpsert(
  secretsDir: string,
  app: string,
  key: string,
  value: string,
): Promise<undefined | InternalError | ValidationError> {
  const line = assignment(key, value)
  if (line instanceof Error) {
    return line
  }
  const appDir = join(secretsDir, app)
  try {
    const created = await mkdir(appDir, { recursive: true, mode: DIR_MODE })
    if (created) {
      // Restore group write after umask without changing another user's directory.
      await chmod(appDir, DIR_MODE)
    }
  } catch (error) {
    return secretFileError('writing', appDir, error)
  }
  const path = join(appDir, '.env')
  const existing = await readEnvIfPresent(path)
  if (existing instanceof Error) {
    return existing
  }
  const { lines, entries } = parseEnv(existing ?? '')
  const idx = entries.get(key)
  if (idx !== undefined) {
    lines[idx] = line
  } else if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines[lines.length - 1] = line
    lines.push('')
  } else {
    lines.push(line)
  }
  return writeSecure(path, lines.join('\n'))
}

/** Removes one secret key from an app env file, returning false when absent. */
export async function secretsRemove(
  secretsDir: string,
  app: string,
  key: string,
): Promise<boolean | InternalError> {
  const path = join(secretsDir, app, '.env')
  const content = await readEnvIfPresent(path)
  if (content instanceof Error) {
    return content
  }
  if (content === undefined) {
    return false
  }
  const { lines, entries } = parseEnv(content)
  const idx = entries.get(key)
  if (idx === undefined) {
    return false
  }
  lines.splice(idx, 1)
  const written = await writeSecure(path, lines.join('\n'))
  if (written instanceof Error) {
    return written
  }
  return true
}

/** Removes the entire managed secrets directory for one app. */
export async function secretsRemoveApp(
  secretsDir: string,
  app: string,
): Promise<undefined | InternalError> {
  const path = join(secretsDir, app)
  try {
    await rm(path, { recursive: true, force: true })
    return
  } catch (error) {
    return secretFileError('removing', path, error)
  }
}
