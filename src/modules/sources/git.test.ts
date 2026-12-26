import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { ConfigSchema } from '@jib/config'
import { pathsGetPaths, pathsRepoPath } from '@jib/paths'
import { githubAuthPemPath } from './backend/github/auth.ts'
import { githubResolveSource } from './backend/github/driver.ts'
import {
  sourcesGitClone,
  sourcesGitDefaultBranch,
  sourcesGitFetch,
  sourcesGitLsRemote,
} from './git.ts'
import { sourcesProbe, sourcesSync } from './service.ts'

async function fixture(testCtx: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'jib-auth-'))
  testCtx.after(() => rm(root, { recursive: true, force: true }))
  const paths = pathsGetPaths(root)
  const cfg = ConfigSchema.parse({
    config_version: 4,
    credentials: {
      app: { provider: 'github', type: 'app', app_id: 123 },
      key: { provider: 'github', type: 'deploy-key' },
    },
    apps: { blog: { repo: 'owner/blog', credentials: 'app' } },
  })
  const app = cfg.apps.blog!
  assert(app.repo !== undefined)
  return { cfg, paths, app, root }
}

async function mockInstallation(testCtx: TestContext, paths: ReturnType<typeof pathsGetPaths>) {
  const token = 'synthetic-token'
  const encoded = Buffer.from('x-access-token:' + token).toString('base64')
  const pem = githubAuthPemPath(paths, 'app')
  await mkdir(dirname(pem), { recursive: true })
  await writeFile(
    pem,
    generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      format: 'pem',
      type: 'pkcs8',
    }),
  )
  testCtx.mock.method(globalThis, 'fetch', async (url: string) =>
    url.endsWith('installations')
      ? Response.json([{ id: 123, account: { login: 'owner' } }])
      : Response.json({ token }, { status: 201 }),
  )
  return { token, encoded }
}

async function legacyCheckout(paths: ReturnType<typeof pathsGetPaths>, repo: string) {
  const dir = join(pathsRepoPath(paths, 'blog', repo), '.git')
  await mkdir(join(dir, 'objects'), { recursive: true })
  await mkdir(join(dir, 'refs'), { recursive: true })
  await writeFile(join(dir, 'HEAD'), 'ref: refs/heads/main\n')
  const config = join(dir, 'config')
  const legacy =
    '[remote "origin"]\n url = https://x-access-token:synthetic@github.com/owner/blog.git\n'
  await writeFile(config, legacy)
  return { config, legacy }
}

void test('successful credential refresh removes the legacy origin token before a failed fetch', async (testCtx) => {
  const { cfg, paths, app, root } = await fixture(testCtx)
  const { config } = await legacyCheckout(paths, app.repo)
  const { encoded } = await mockInstallation(testCtx, paths)
  // Delegate checkout inspection and origin updates to Git. Stop at the network boundary.
  await writeFile(
    join(root, 'git'),
    `#!/bin/sh
set -eu
PATH=\${PATH#*:}
if [ "$1" = "-C" ] && [ "$3" = "fetch" ]; then
  test "$(git -C "$2" config --local --get remote.origin.url)" = "https://github.com/owner/blog.git"
  test "$GIT_CONFIG_VALUE_1" = "Authorization: Basic ${encoded}"
  echo "simulated offline fetch" >&2
  exit 1
fi
exec git "$@"
`,
    { mode: 0o700 },
  )
  const previous = process.env.PATH
  process.env.PATH = root + ':' + previous
  try {
    const result = await sourcesSync(cfg, paths, { app: 'blog' })
    assert(result instanceof Error)
    assert.match(result.message, /git fetch: simulated offline fetch/)
    const contents = await readFile(config, 'utf8')
    assert(contents.includes('https://github.com/owner/blog.git'))
    assert(!contents.includes('synthetic') && !contents.includes(encoded))
  } finally {
    process.env.PATH = previous
  }
})

void test('GitHub App credentials are scoped to a repository, absent from argv and redacted on failure', async (testCtx) => {
  const { cfg, paths, app, root } = await fixture(testCtx)
  const { token, encoded } = await mockInstallation(testCtx, paths)
  const remote = await githubResolveSource(cfg, app, paths)
  assert(!(remote instanceof Error))
  const { url, env } = remote
  assert.equal(url, 'https://github.com/owner/blog.git')
  const previous = process.env.PATH
  const executable = join(root, 'git')
  // Stand in for the network transport. Use real Git to check URL matching.
  await writeFile(
    executable,
    `#!/bin/sh
set -eu
cd "${root}"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
PATH=\${PATH#*:}
printf '%s\\n' "$*" >> "${root}/calls"
test "$(git config --get-urlmatch http.extraHeader ${url})" = "Authorization: Basic ${encoded}"
test "$(git config --get-urlmatch http.followRedirects ${url})" = false
test -z "$(git config --get-urlmatch http.extraHeader https://github.com/owner/blog.git-other)"
test -z "$(git config --get-urlmatch http.extraHeader https://example.org/owner/blog.git)"
echo 'simulated failure ${token} ${encoded}' >&2
exit 1
`,
    { mode: 0o700 },
  )
  process.env.PATH = root + ':' + previous
  try {
    for (const error of [
      await sourcesGitClone(url, join(root, 'checkout'), { env }),
      await sourcesGitFetch(root, 'main', env),
      await sourcesGitLsRemote(url, 'main', env),
      await sourcesGitDefaultBranch(url, env),
    ]) {
      assert(error instanceof Error)
      assert.match(error.message, /simulated failure \[redacted\] \[redacted\]/)
      assert(!error.message.includes(token) && !error.message.includes(encoded))
    }
  } finally {
    process.env.PATH = previous
  }
  const calls = await readFile(join(root, 'calls'), 'utf8')
  assert.equal(calls.trim().split('\n').length, 4)
  assert(!calls.includes(token) && !calls.includes(encoded))
})

void test('failed credential refresh cleans only the matching managed origin on sync, never on probe', async (testCtx) => {
  const { cfg, paths, app } = await fixture(testCtx)
  const { config, legacy } = await legacyCheckout(paths, app.repo)
  assert((await sourcesProbe(cfg, paths, { app: 'blog' })) instanceof Error)
  assert.equal(await readFile(config, 'utf8'), legacy)
  const result = await sourcesSync(cfg, paths, { app: 'blog' })
  assert(result instanceof Error)
  assert(!result.message.includes('synthetic'))
  const cleaned = await readFile(config, 'utf8')
  assert(cleaned.includes('https://github.com/owner/blog.git'))
  assert(!cleaned.includes('synthetic'))
  const other = legacy.replace('owner/blog', 'owner/different')
  await writeFile(config, other)
  assert((await sourcesSync(cfg, paths, { app: 'blog' })) instanceof Error)
  assert.equal(await readFile(config, 'utf8'), other)
})

void test('public, external and deploy-key repositories keep their authentication modes', async (testCtx) => {
  const { cfg, paths, app } = await fixture(testCtx)
  const external = 'https://example.org/owner/blog.git'
  assert.deepEqual(await githubResolveSource(cfg, { ...app, repo: external }, paths), {
    url: external,
    env: {},
  })
  assert.deepEqual(await githubResolveSource(cfg, { ...app, credentials: undefined }, paths), {
    url: 'https://github.com/owner/blog.git',
    env: {},
  })
  const ssh = await githubResolveSource(cfg, { ...app, credentials: 'key' }, paths)
  assert(!(ssh instanceof Error))
  assert.equal(ssh.url, 'git@github.com:owner/blog.git')
  assert(ssh.env.GIT_SSH_COMMAND)
  assert(!ssh.env.httpsAuth)
})
