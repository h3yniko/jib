import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ValidationError } from '@jib/errors'
import { configLoad } from './load.ts'

void test('legacy migration lists require an explicit move to Compose unless empty', async (testCtx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-load-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'config.yml')
  const app = 'config_version: 3\napps:\n  blog:\n    repo: local\n    pre_deploy: '
  await writeFile(file, app + '[{service: migrations}]')
  const error = await configLoad(file)
  assert(error instanceof ValidationError)
  assert.match(
    error.message,
    /apps.blog.pre_deploy.*Compose depends_on.*service_completed_successfully/,
  )
  await writeFile(file, app + '[]')
  const cfg = await configLoad(file)
  assert(!(cfg instanceof Error))
  assert(!Object.hasOwn(cfg.apps.blog!, 'pre_deploy'))
})
