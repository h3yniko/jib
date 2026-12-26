import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigSchema, configWrite } from '@jib/config'
import { InternalError } from '@jib/errors'
import { pathsGetPaths } from '@jib/paths'
import { notificationsWriteToken } from '@/modules/notifications/storage.ts'
import { notificationsDeliver } from './deliver.ts'

void test('daily preparation retries on the same day but an uncertain dispatch stays claimed', async (testCtx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-daily-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const paths = pathsGetPaths(root)
  await mkdir(paths.stateDir)
  const marker = join(paths.stateDir, 'notifications-date')
  const cfg = ConfigSchema.parse({
    config_version: 4,
    notifications: { provider: 'telegram', chat_id: '123', daily_at: '11:00', timezone: 'UTC' },
  })
  assert.equal(await configWrite(paths.configFile, cfg), undefined)
  assert.equal(await notificationsWriteToken({ paths }, 'synthetic'), undefined)
  const unavailable = new InternalError('report unavailable')
  const timeout = new InternalError('delivery timed out')
  let attempts = 0
  let dispatches = 0
  const deliver = () =>
    notificationsDeliver(
      { paths },
      { kind: 'daily' },
      {
        report: async () => (++attempts === 1 ? unavailable : 'ready'),
        send: async (_ctx, _chat, text) => {
          assert.equal(text, 'ready')
          assert.match(await readFile(marker, 'utf8'), /^\d{4}-\d{2}-\d{2}$/)
          dispatches++
          return timeout
        },
      },
    )
  assert.equal(await deliver(), unavailable)
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
  assert.equal(await deliver(), timeout)
  assert.equal(await deliver(), undefined)
  assert.equal(attempts, 2)
  assert.equal(dispatches, 1)
})
