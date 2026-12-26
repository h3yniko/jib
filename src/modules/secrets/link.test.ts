import assert from 'node:assert/strict'
import { readlink, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathsGetPaths } from '@jib/paths'
import { secretsLinkEnv } from './link.ts'

void test('removed managed env deletes only its owned link and preserves local env', async (testCtx) => {
  const root = await mkdtemp(join(tmpdir(), 'jib-env-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const paths = pathsGetPaths(root)
  const managed = join(paths.secretsDir, 'blog', '.env')
  const local = join(root, '.env')
  await mkdir(join(paths.secretsDir, 'blog'), { recursive: true })
  await writeFile(managed, 'URL=first\n')
  assert.equal(await secretsLinkEnv(paths, 'blog', root), undefined)
  assert.equal(await readFile(local, 'utf8'), 'URL=first\n')
  await rm(managed)
  assert.equal(await secretsLinkEnv(paths, 'blog', root), undefined)
  await assert.rejects(readFile(local), { code: 'ENOENT' })
  await writeFile(local, 'LOCAL=keep\n')
  assert.equal(await secretsLinkEnv(paths, 'blog', root), undefined)
  assert.equal(await readFile(local, 'utf8'), 'LOCAL=keep\n')
  await rm(local)
  await writeFile(join(root, 'custom.env'), 'CUSTOM=keep\n')
  await symlink(join(root, 'custom.env'), local)
  assert.equal(await secretsLinkEnv(paths, 'blog', root), undefined)
  assert.equal(await readFile(local, 'utf8'), 'CUSTOM=keep\n')
})

void test('managed env links are repeatable and cannot replace files or unrelated links', async (ctx) => {
  const paths = pathsGetPaths(await mkdtemp(join(tmpdir(), 'jib-link-')))
  ctx.after(() => rm(paths.root, { recursive: true, force: true }))
  const managed = join(paths.secretsDir, 'demo', '.env')
  const local = join(paths.root, '.env')
  await mkdir(join(paths.secretsDir, 'demo'), { recursive: true })
  await writeFile(managed, 'MANAGED=value')
  await writeFile(local, 'USER=value')
  const link = () => secretsLinkEnv(paths, 'demo', paths.root)
  assert((await link()) instanceof Error)
  assert.equal(await readFile(local, 'utf8'), 'USER=value')
  await rm(local)
  await symlink('unrelated', local)
  assert((await link()) instanceof Error)
  assert.equal(await readlink(local), 'unrelated')
  await rm(local)
  assert.equal(await link(), undefined)
  assert.equal(await link(), undefined)
  assert.equal(await readlink(local), managed)
  await rm(managed)
  assert.equal(await link(), undefined)
  await assert.rejects(readlink(local), { code: 'ENOENT' })
})
