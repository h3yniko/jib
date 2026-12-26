import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AppSchema } from '@jib/config'
import { pathsGetPaths } from '@jib/paths'
import { dockerSyncOverride } from './routes.ts'

void test('override preparation propagates filesystem failures', async (testCtx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-prepare-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const paths = pathsGetPaths(root)
  await writeFile(join(root, 'compose.yml'), 'services:\n  web:\n    image: nginx\n')
  await writeFile(paths.overridesDir, 'blocks mkdir')
  assert(
    (await dockerSyncOverride(
      paths,
      'blog',
      AppSchema.parse({ repo: 'local', compose: ['compose.yml'] }),
      root,
    )) instanceof Error,
  )
})

void test('managed image overrides update the tag and preserve the generated volume definition', async (ctx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-image-'))
  ctx.after(() => rm(root, { recursive: true, force: true }))
  const paths = pathsGetPaths(root)
  await mkdir(paths.composeDir)
  const file = join(paths.composeDir, 'cache.yml')
  const base =
    'services:\n  app:\n    image: redis:6\n    volumes: [cache:/data]\nvolumes:\n  cache: {}\n'
  await writeFile(file, base)
  const cfg = AppSchema.parse({ repo: 'local', image: 'redis:7', compose: [file] })
  assert.equal(await dockerSyncOverride(paths, 'cache', cfg, root), undefined)
  assert.match(await readFile(join(paths.overridesDir, 'cache.yml'), 'utf8'), /image: redis:7/)
  assert.equal(await readFile(file, 'utf8'), base)
})
