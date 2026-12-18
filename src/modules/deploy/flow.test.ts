import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigSchema, configWrite } from '@jib/config'
import { InternalError } from '@jib/errors'
import { pathsGetPaths, pathsRepoPath } from '@jib/paths'
import { stateAcquireLock, stateLoad, stateSave } from '@jib/state'
import { deployRun } from '@/flows/deploy/run.ts'
import { deployRunFlow } from './flow.ts'

void test('rebuild records and notifies the local revision without syncing or guessing its branch', async (testCtx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-rebuild-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const paths = pathsGetPaths(root)
  const cfg = ConfigSchema.parse({
    config_version: 3,
    apps: { blog: { repo: 'owner/blog' }, cache: { repo: 'local', image: 'redis:latest' } },
  })
  assert.equal(await configWrite(paths.configFile, cfg), undefined)
  const checkout = pathsRepoPath(paths, 'blog', 'owner/blog')
  await mkdir(checkout, { recursive: true })
  await mkdir(pathsRepoPath(paths, 'cache', 'local'), { recursive: true })
  const notifications: [string, boolean][] = []
  let fail = false
  const build = (app: string) =>
    deployRun(
      { cfg, paths },
      { app, trigger: 'manual', rebuild: true },
      {
        acquireLock: stateAcquireLock,
        load: stateLoad,
        save: stateSave,
        sync: async () => assert.fail('unexpected sync'),
        readHead: async (dir) => {
          assert.equal(dir, checkout)
          const locked = await stateAcquireLock(paths.locksDir, app, { blocking: false })
          assert(locked instanceof Error)
          return 'current-head'
        },
        deploy: (deps, cmd, emit) =>
          deployRunFlow(deps, cmd, emit, async () =>
            fail ? new InternalError('health failed') : undefined,
          ),
        notify: async (_ctx, event) => {
          const release = await stateAcquireLock(paths.locksDir, app, { blocking: false })
          assert(!(release instanceof Error))
          await release()
          assert.equal(event.trigger, 'manual')
          assert.equal(event.ref, undefined)
          notifications.push([event.revision, event.success])
        },
      },
    )
  fail = true
  assert((await build('blog')) instanceof InternalError)
  const failed = await stateLoad(paths.stateDir, 'blog')
  assert(!(failed instanceof Error))
  assert.notEqual(failed.deployed_sha, 'current-head')
  fail = false
  for (const [app, expected] of Object.entries({ blog: 'current-head', cache: 'redis:latest' })) {
    const result = await build(app)
    assert(!(result instanceof Error))
    assert.equal(result.sha, expected)
    const state = await stateLoad(paths.stateDir, app)
    assert(!(state instanceof Error))
    assert.equal(state.deployed_sha, expected)
    assert.equal(state.last_deploy_status, 'success')
  }
  assert.deepEqual(notifications, [
    ['current-head', false],
    ['current-head', true],
    ['redis:latest', true],
  ])
})
