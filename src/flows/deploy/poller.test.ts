import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ConfigSchema, configWrite } from '@jib/config'
import { InternalError } from '@jib/errors'
import { loggingCreateLogger } from '@jib/logging'
import { pathsGetPaths, pathsRepoPath } from '@jib/paths'
import { stateAcquireLock, stateEmpty, stateLoad, stateSave } from '@jib/state'
import { deployRun } from '@/flows/deploy/run.ts'
import { watcherPollApp, watcherRunPollCycle, watcherRunPoller } from './poller.ts'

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
    reconcile: async () => new InternalError('build failed'),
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
      reconcile: async () => undefined,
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
  await mkdir(pathsRepoPath(ctx.paths, 'blog', 'owner/blog'), { recursive: true })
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
      readHead: async () => {
        await race('checkout')
        return 'manual'
      },
      reconcile: async () => {
        await race('build')
        return undefined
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

void test('a sync failure records the attempt but preserves the successful deployment', async (testCtx) => {
  const { ctx, deps } = await fixture(testCtx)
  const original = {
    ...stateEmpty('blog'),
    deployed_sha: 'last-good',
    last_deploy_status: 'success',
    applied: { runtime: 'current' },
  }
  await stateSave(ctx.paths.stateDir, 'blog', original)
  const error = await watcherPollApp(ctx, 'blog', {
    ...deps,
    operations: { ...deps.operations, sync: async () => new InternalError('fetch failed') },
  })
  assert(error instanceof Error)
  const state = await stateLoad(ctx.paths.stateDir, 'blog')
  assert(!(state instanceof Error))
  assert.equal(state.last_deploy_status, 'failure')
  assert.equal(state.last_deploy_error, 'fetch failed')
  assert.equal(state.last_auto_attempted_sha, 'broken-revision')
  assert.equal(state.deployed_sha, 'last-good')
  assert.deepEqual(state.applied, original.applied)
})

void test('a moved HEAD after add inspection prevents the build', async (testCtx) => {
  const { ctx, deps } = await fixture(testCtx)
  const error = await deployRun(
    ctx,
    { app: 'blog', trigger: 'manual', inspectedSha: 'before' },
    {
      ...deps.operations,
      readHead: async () => 'after',
      reconcile: async () => assert.fail('unexpected build'),
    },
  )
  assert(error instanceof Error)
  assert.match(error.message, /changed after inspection/)
})

void test('shutdown during a probe skips the claim and the remaining apps', async (testCtx) => {
  const { ctx, deps, attempted } = await fixture(testCtx)
  ctx.cfg.apps.next = ctx.cfg.apps.blog!
  const abort = new AbortController()
  const calls: string[] = []
  const error = await watcherRunPoller(
    {
      paths: ctx.paths,
      log: loggingCreateLogger('test'),
      getConfig: () => ctx.cfg,
      pollApp: async (context, name) =>
        watcherPollApp(context, name, {
          ...deps,
          probe: async (_cfg, _paths, target) => {
            assert.equal(target.signal, abort.signal)
            calls.push(name)
            abort.abort()
            return deps.probe()
          },
        }),
    },
    abort.signal,
  )
  assert.equal(error, undefined)
  assert.deepEqual(calls, ['blog'])
  assert.deepEqual(attempted, [])
  assert.deepEqual(await stateLoad(ctx.paths.stateDir, 'blog'), stateEmpty('blog'))
})

void test('one-shot polling reports errors after checking the remaining apps', async (testCtx) => {
  const { ctx } = await fixture(testCtx)
  ctx.cfg.apps.next = ctx.cfg.apps.blog!
  const calls: string[] = []
  const error = await watcherRunPollCycle({
    paths: ctx.paths,
    log: loggingCreateLogger('test'),
    getConfig: () => ctx.cfg,
    pollApp: async (_context, name) => {
      calls.push(name)
      return name === 'blog' ? new InternalError('timeout') : undefined
    },
  })
  assert(error instanceof Error)
  assert.deepEqual(calls, ['blog', 'next'])
})
