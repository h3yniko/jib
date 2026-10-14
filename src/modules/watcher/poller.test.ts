import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ConfigSchema } from '@jib/config'
import { InternalError } from '@jib/errors'
import { loggingCreateLogger } from '@jib/logging'
import { pathsGetPaths } from '@jib/paths'
import { stateEmpty, stateLoad, stateSave } from '@jib/state'
import { watcherPollApp } from './poller.ts'

async function fixture(testCtx: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'jib-watcher-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const ctx = {
    cfg: ConfigSchema.parse({ config_version: 3, apps: { blog: { repo: 'owner/blog' } } }),
    paths: pathsGetPaths(root),
    log: loggingCreateLogger('watcher-test'),
  }
  let sha = 'broken-revision'
  let locked = false
  const attempted: string[] = []
  const deps = {
    probe: async () => ({ sha, branch: 'main', workdir: root }),
    deploy: async (_ctx: unknown, input: { ref?: string }) => {
      assert.equal(locked, false, 'release the state lock before the deployment takes its lock')
      const state = await stateLoad(ctx.paths.stateDir, 'blog')
      assert(!(state instanceof Error))
      assert.equal(
        state.last_auto_attempted_sha,
        input.ref,
        'persist the exact SHA before deploying',
      )
      attempted.push(input.ref ?? '')
      return new InternalError('build failed')
    },
    acquireLock: async () => {
      locked = true
      return async () => {
        locked = false
      }
    },
    load: stateLoad,
    save: stateSave,
  }
  return { ctx, deps, attempted, changeRevision: (next: string) => (sha = next) }
}

void test('a failed revision is skipped across polls and restarts; a new revision is attempted', async (testCtx) => {
  const { ctx, deps, attempted, changeRevision } = await fixture(testCtx)
  const error = await watcherPollApp(ctx, 'blog', deps)
  assert(error instanceof InternalError)
  assert.match(error.message, /jib deploy blog/)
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
      deploy: async () => {
        throw new Error('interrupted deployment')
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
    deploy: async (_ctx: unknown, input: { ref?: string }) => {
      const state = await stateLoad(ctx.paths.stateDir, 'blog')
      assert(!(state instanceof Error))
      const sha = input.ref ?? ''
      attempted.push(sha)
      assert.equal(
        await stateSave(ctx.paths.stateDir, 'blog', { ...state, deployed_sha: sha }),
        undefined,
      )
      return { app: 'blog', durationMs: 0, preparedSha: sha, sha, workdir: '' }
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
    assert((await watcherPollApp(ctx, 'blog', { ...deps, ...overrides })) instanceof InternalError)
  }
  assert.deepEqual(attempted, [])
  assert((await watcherPollApp(ctx, 'blog', deps)) instanceof InternalError)
  assert.deepEqual(attempted, ['broken-revision'])
})
