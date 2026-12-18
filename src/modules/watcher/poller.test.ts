import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ConfigSchema, configWrite } from '@jib/config'
import { InternalError } from '@jib/errors'
import { pathsGetPaths } from '@jib/paths'
import { stateAcquireLock, stateEmpty, stateLoad, stateSave } from '@jib/state'
import { deployRun } from '@/flows/deploy/run.ts'
import { watcherPollApp } from './poller.ts'

async function fixture(testCtx: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'jib-watcher-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const ctx = {
    cfg: ConfigSchema.parse({ config_version: 3, apps: { blog: { repo: 'owner/blog' } } }),
    paths: pathsGetPaths(root),
  }
  assert.equal(await configWrite(ctx.paths.configFile, ctx.cfg), undefined)
  let sha = 'broken-revision'
  const attempted: string[] = []
  const operations = {
    acquireLock: stateAcquireLock,
    load: stateLoad,
    readHead: async () => assert.fail('unexpected local rebuild'),
    save: stateSave,
    sync: async (_cfg: unknown, _paths: unknown, _target: unknown, ref?: string) => {
      const state = await stateLoad(ctx.paths.stateDir, 'blog')
      assert(!(state instanceof Error))
      assert.equal(state.last_auto_attempted_sha, ref, 'persist exact SHA before checkout')
      attempted.push(ref ?? '')
      return { sha: ref ?? '', workdir: root }
    },
    deploy: async () => new InternalError('build failed'),
    notify: async () => {},
  }
  const deps = { probe: async () => ({ sha, branch: 'main', workdir: root }), operations }
  return { ctx, deps, attempted, changeRevision: (next: string) => (sha = next) }
}

void test('a failed revision is skipped across polls and restarts; a new revision is attempted', async (testCtx) => {
  const { ctx, deps, attempted, changeRevision } = await fixture(testCtx)
  const error = await watcherPollApp(ctx, 'blog', deps)
  assert(error instanceof InternalError)
  assert.match(error.message, /jib pull blog --ref broken-revision && jib rebuild blog/)
  assert.equal(await watcherPollApp(ctx, 'blog', deps), undefined)
  assert.equal(await watcherPollApp(ctx, 'blog', deps), undefined)
  assert.deepEqual(attempted, ['broken-revision'])
  changeRevision('fixed-revision')
  assert((await watcherPollApp(ctx, 'blog', deps)) instanceof InternalError)
  assert.deepEqual(attempted, ['broken-revision', 'fixed-revision'])
})

void test('an unexpected deployment throw also leaves the revision marked as attempted', async (testCtx) => {
  const { ctx, deps, attempted } = await fixture(testCtx)
  assert(
    (await watcherPollApp(ctx, 'blog', {
      ...deps,
      operations: {
        ...deps.operations,
        sync: async () => {
          throw new Error('interrupted deployment')
        },
      },
    })) instanceof InternalError,
  )
  assert.equal(await watcherPollApp(ctx, 'blog', deps), undefined)
  assert.deepEqual(attempted, [])
})

void test('an earlier revision can be attempted again after another attempt and a manual deployment', async (testCtx) => {
  const { ctx, deps, attempted, changeRevision } = await fixture(testCtx)
  const successfulDeps = {
    ...deps,
    operations: {
      ...deps.operations,
      deploy: async (_ctx: unknown, input: { sha?: string }) => {
        const state = await stateLoad(ctx.paths.stateDir, 'blog')
        assert(!(state instanceof Error))
        const sha = input.sha
        assert(sha)
        assert.equal(
          await stateSave(ctx.paths.stateDir, 'blog', { ...state, deployed_sha: sha }),
          undefined,
        )
        return { deployedSHA: sha, durationMs: 0 }
      },
    },
  }
  assert.equal(await watcherPollApp(ctx, 'blog', successfulDeps), undefined)
  changeRevision('next-revision')
  assert((await watcherPollApp(ctx, 'blog', deps)) instanceof InternalError)
  const state = await stateLoad(ctx.paths.stateDir, 'blog')
  assert(!(state instanceof Error))
  assert.equal(
    await stateSave(ctx.paths.stateDir, 'blog', { ...state, deployed_sha: 'manual-revision' }),
    undefined,
  )
  changeRevision('broken-revision')
  assert((await watcherPollApp(ctx, 'blog', deps)) instanceof InternalError)
  assert.deepEqual(attempted, ['broken-revision', 'next-revision', 'broken-revision'])
})

void test('existing successful deployment state is preserved and skipped after a watcher restart', async (testCtx) => {
  const { ctx, deps, attempted } = await fixture(testCtx)
  const state = { ...stateEmpty('blog'), deployed_sha: 'broken-revision' }
  assert.equal(await stateSave(ctx.paths.stateDir, 'blog', state), undefined)
  assert.equal(await watcherPollApp(ctx, 'blog', deps), undefined)
  assert.deepEqual(await stateLoad(ctx.paths.stateDir, 'blog'), state)
  assert.deepEqual(attempted, [])
})

void test('state-save failure or lock contention prevents an unrecorded deployment', async (testCtx) => {
  const { ctx, deps, attempted } = await fixture(testCtx)
  for (const overrides of [
    { save: async () => new InternalError('disk full') },
    { acquireLock: async () => new InternalError('lock held') },
  ]) {
    assert(
      (await watcherPollApp(ctx, 'blog', {
        ...deps,
        operations: { ...deps.operations, ...overrides },
      })) instanceof InternalError,
    )
  }
  assert.deepEqual(attempted, [])
  assert((await watcherPollApp(ctx, 'blog', deps)) instanceof InternalError)
  assert.deepEqual(attempted, ['broken-revision'])
})

void test('manual deploy holds one lock from checkout through deployment and releases before notification', async (testCtx) => {
  const { ctx, deps, attempted } = await fixture(testCtx)
  const blocked: string[] = []
  let notified = false
  const race = async (stage: string) => {
    const error = await watcherPollApp(ctx, 'blog', deps)
    if (error?.message.includes('held by another process')) {
      blocked.push(stage)
    }
  }
  const result = await deployRun(
    ctx,
    { app: 'blog', trigger: 'manual' },
    {
      ...deps.operations,
      sync: async () => {
        await race('checkout')
        return { sha: 'manual', workdir: ctx.paths.root }
      },
      deploy: async () => {
        await race('build')
        return { deployedSHA: 'manual', durationMs: 0 }
      },
      notify: async () => {
        const release = await stateAcquireLock(ctx.paths.locksDir, 'blog', { blocking: false })
        assert(!(release instanceof Error))
        await release()
        notified = true
      },
    },
  )
  assert(!(result instanceof Error))
  assert.deepEqual(blocked, ['checkout', 'build'])
  assert.equal(notified, true)
  assert.deepEqual(attempted, [])
  await watcherPollApp(ctx, 'blog', deps)
  assert.deepEqual(attempted, ['broken-revision'])
})

void test('a stale watcher probe cannot recreate a removed app', async (testCtx) => {
  const { ctx, deps, attempted } = await fixture(testCtx)
  const result = await watcherPollApp(ctx, 'blog', {
    ...deps,
    probe: async () => {
      assert.equal(await configWrite(ctx.paths.configFile, { ...ctx.cfg, apps: {} }), undefined)
      return deps.probe()
    },
  })
  assert.equal(result, undefined)
  assert.deepEqual(attempted, [])
  assert.deepEqual(await stateLoad(ctx.paths.stateDir, 'blog'), stateEmpty('blog'))
})
