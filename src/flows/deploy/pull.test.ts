import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigSchema, configWrite } from '@jib/config'
import { InternalError } from '@jib/errors'
import { pathsGetPaths, pathsRepoPath } from '@jib/paths'
import { stateLoad, stateSave, stateEmpty, stateAcquireLock } from '@jib/state'
import { deployPull } from './pull.ts'

void test('pull locks the checkout and syncs the requested ref without marking it deployed', async (testCtx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-pull-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const ctx = {
    paths: pathsGetPaths(root),
    cfg: ConfigSchema.parse({ config_version: 3, apps: { blog: { repo: 'owner/blog' } } }),
  }
  assert.equal(await configWrite(ctx.paths.configFile, ctx.cfg), undefined)
  const before = { ...stateEmpty('blog'), deployed_sha: 'old', last_auto_attempted_sha: 'failed' }
  assert.equal(await stateSave(ctx.paths.stateDir, 'blog', before), undefined)
  const ready = { workdir: root, sha: 'new' }
  const result = await deployPull(ctx, 'blog', 'v2', async (_cfg, paths, target, ref) => {
    assert.equal(target.app, 'blog')
    assert.equal(ref, 'v2')
    const lock = await stateAcquireLock(paths.locksDir, 'blog', { blocking: false })
    if (!(lock instanceof Error)) {
      await lock()
      assert.fail('checkout not locked')
    }
    return ready
  })
  assert.deepEqual(result, ready)
  const failed = await deployPull(
    ctx,
    'blog',
    undefined,
    async () => new InternalError('fetch failed'),
  )
  assert(failed instanceof Error)
  assert.equal(failed.message, 'fetch failed')
  assert.deepEqual(await stateLoad(ctx.paths.stateDir, 'blog'), before)
  const release = await stateAcquireLock(ctx.paths.locksDir, 'blog', { blocking: false })
  assert(!(release instanceof Error))
  try {
    const busy = await deployPull(ctx, 'blog', undefined, async () => ready)
    assert(busy instanceof Error)
    assert.match(busy.message, /held by another process/)
  } finally {
    await release()
  }
})

void test('pull leaves existing files intact when Git cannot verify a checkout', async (testCtx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-pull-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const ctx = {
    paths: pathsGetPaths(root),
    cfg: ConfigSchema.parse({ config_version: 3, apps: { blog: { repo: '/missing/test-repo' } } }),
  }
  assert.equal(await configWrite(ctx.paths.configFile, ctx.cfg), undefined)
  const dir = pathsRepoPath(ctx.paths, 'blog', '/missing/test-repo')
  await mkdir(dir, { recursive: true })
  const local = join(dir, 'local')
  await writeFile(local, 'keep me')
  const result = await deployPull(ctx, 'blog')
  assert(result instanceof Error)
  assert.match(result.message, /ownership.*origin remote/)
  assert.equal(await readFile(local, 'utf8'), 'keep me')
})

void test('image-backed apps reject Git pull without trying to sync', async (testCtx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-pull-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const ctx = {
    paths: pathsGetPaths(root),
    cfg: ConfigSchema.parse({
      config_version: 3,
      apps: { cache: { repo: 'local', image: 'redis:latest' } },
    }),
  }
  assert.equal(await configWrite(ctx.paths.configFile, ctx.cfg), undefined)
  const result = await deployPull(ctx, 'cache')
  assert(result instanceof Error)
  assert.match(result.message, /Docker image.*no Git checkout/)
})
