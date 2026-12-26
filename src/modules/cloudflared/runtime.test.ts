import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { cloudflaredReady } from './runtime.ts'

void test('tunnel readiness finds the current metrics port outside the recent log tail', async (ctx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-tunnel-logs-'))
  const original = process.env.PATH
  ctx.after(async () => {
    process.env.PATH = original
    await rm(root, { recursive: true, force: true })
  })
  const start = '2026-10-02T00:00:00.000000000Z'
  await writeFile(
    join(root, 'docker'),
    `#!/bin/sh
case "$*" in
 inspect*) echo '${start}' ;;
 "logs --since ${start} --until 2026-10-02T00:01:30.000Z demo") echo 'Starting metrics server on [::]:20242/metrics' >&2 ;;
 "logs --since ${start} --tail 200 demo") echo 'Registered tunnel connection' >&2 ;;
 *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  )
  process.env.PATH = root + ':' + original
  const fetch = ctx.mock.method(globalThis, 'fetch', async () => new Response('', { status: 200 }))
  assert.equal(await cloudflaredReady('demo', undefined, 1), true)
  assert.equal(fetch.mock.calls[0]?.arguments[0], 'http://127.0.0.1:20242/ready')
})
