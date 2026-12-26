import { mkdir, rm, writeFile, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { configLoad, configWrite, type Config, SourceSchema } from '@jib/config'
import { InternalError, NotFoundError, ValidationError } from '@jib/errors'
import { type Paths, pathsCredsPath, pathsEnsureCredsDirResult } from '@jib/paths'
import { tuiPromptStringResult, tuiPromptSelectResult, tuiPromptPasswordResult } from '@jib/tui'
import { githubAuthPemPath } from './backend/github/auth.ts'
import { githubDeployKeyPaths } from './backend/github/keygen.ts'
import { sourcesSetupRef } from './flow.ts'

export async function sourcesSetupCredentials(ctx: { paths: Paths; cfg: Config }) {
  const provider = await tuiPromptSelectResult({
    message: 'Credential provider',
    options: [
      { label: 'GitHub', value: 'github' },
      { label: 'Docker registry', value: 'docker' },
    ],
  })
  if (provider instanceof Error) {
    return provider
  }
  if (provider === 'github') {
    return sourcesSetupRef(ctx)
  }
  const name = await tuiPromptStringResult({ message: 'Credential name' })
  if (name instanceof Error) {
    return name
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || ctx.cfg.credentials[name]) {
    return new ValidationError('Expected an unused credential name')
  }
  const registry = await tuiPromptStringResult({
    message: 'Registry hostname',
    initialValue: 'docker.io',
  })
  if (registry instanceof Error) {
    return registry
  }
  const credential = SourceSchema.safeParse({ provider: 'docker', registry })
  if (!credential.success) {
    return new ValidationError('Expected a registry hostname with optional port')
  }
  const user = await tuiPromptStringResult({ message: 'Registry username' })
  if (user instanceof Error) {
    return user
  }
  const password = await tuiPromptPasswordResult({ message: 'Registry access token' })
  if (password instanceof Error) {
    return password
  }
  if (!user || user.includes(':') || !password) {
    return new ValidationError('Expected a username and access token')
  }
  const parent = await pathsEnsureCredsDirResult(ctx.paths, 'docker')
  if (parent instanceof Error) {
    return parent
  }
  const dir = join(parent, name)
  let saved = false
  const path = join(dir, 'config.json')
  try {
    await mkdir(dir, { mode: 0o2770 })
  } catch (cause) {
    return new InternalError('Could not create a new registry credential directory', { cause })
  }
  try {
    // Docker reads this private configuration only for the selected image app.
    const key = registry === 'docker.io' ? 'https://index.docker.io/v1/' : registry
    const auth = Buffer.from(user + ':' + password).toString('base64')
    await writeFile(path, JSON.stringify({ auths: { [key]: { auth } } }), {
      flag: 'wx',
      mode: 0o640,
    })
    const cfg = await configLoad(ctx.paths.configFile)
    if (cfg instanceof Error) {
      return cfg
    }
    if (cfg.credentials[name]) {
      return new ValidationError('Credential name already in use')
    }
    cfg.credentials[name] = credential.data
    const error = await configWrite(ctx.paths.configFile, cfg)
    if (error) {
      return error
    }
    saved = true
    return name
  } catch (cause) {
    return new InternalError('Could not save registry credentials', { cause })
  } finally {
    if (!saved) {
      await rm(path, { force: true })
      await rmdir(dir)
    }
  }
}

export async function sourcesRemoveCredentials(ctx: { paths: Paths; cfg: Config }, name: string) {
  const { paths, cfg } = ctx
  const credential = cfg.credentials[name]
  if (!Object.hasOwn(cfg.credentials, name) || !credential) {
    return new NotFoundError('Unknown credential: ' + name)
  }
  for (const [app, spec] of Object.entries(cfg.apps)) {
    if (spec.credentials === name) {
      return new ValidationError('Credentials are in use by ' + app)
    }
  }
  const credentials = { ...cfg.credentials }
  delete credentials[name]
  const error = await configWrite(paths.configFile, { ...cfg, credentials })
  if (error) {
    return error
  }
  try {
    if (credential.provider === 'docker') {
      const dir = pathsCredsPath(paths, 'docker', name)
      await rm(join(dir, 'config.json'), { force: true })
      await rmdir(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') {
          throw err
        }
      })
    } else if (credential.type === 'app') {
      await rm(githubAuthPemPath(paths, name), { force: true })
    } else {
      const keys = githubDeployKeyPaths(paths, name)
      await rm(keys.privateKey, { force: true })
      await rm(keys.publicKey, { force: true })
    }
  } catch (cause) {
    return new InternalError(
      'Credential removed from config but its files require cleanup: ' + name,
      { cause },
    )
  }
}
