import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readlink, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigSchema, configLoad, configWrite } from '@jib/config'
import { pathsGetPaths, pathsRepoPath } from '@jib/paths'

void test('CLI dispatch, failed inspection and failed build use isolated projects', async (ctx) => {
  const paths = pathsGetPaths(await mkdtemp(join(tmpdir(), 'jib-dispatch-')))
  ctx.after(() => rm(paths.root, { recursive: true, force: true }))
  const cfg = ConfigSchema.parse({ config_version: 4, apps: { demo: { repo: 'org/demo' } } })
  assert.equal(await configWrite(paths.configFile, cfg), undefined)
  const repo = pathsRepoPath(paths, 'demo', 'org/demo')
  const local = pathsRepoPath(paths, 'existing', 'org/existing')
  await mkdir(repo, { recursive: true })
  await mkdir(local, { recursive: true })
  await mkdir(join(local, '.git'))
  await writeFile(join(local, 'keep'), 'original')
  const base = 'services:\n  web:\n    build: .\n'
  // The optional profile is not active in the merged model returned by Compose.
  await writeFile(
    join(repo, 'docker-compose.yml'),
    base + '  tools:\n    image: alpine\n    profiles: [tools]\n',
  )
  const trace = join(paths.root, 'trace')
  await writeFile(
    join(paths.root, 'docker'),
    `#!/bin/sh
echo "$@" >> "$JIB_ROOT/trace"
case " $* " in
 *" config "*) echo '{"services":{"web":{"build":{"context":"."}}}}' ;;
 *" build "*) kill -TERM $$ ;;
 *) echo "$@" ;;
esac
`,
    { mode: 0o700 },
  )
  await writeFile(
    join(paths.root, 'git'),
    '#!/bin/sh\necho aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa HEAD\n',
    { mode: 0o700 },
  )
  await writeFile(join(paths.root, 'sudo'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'src/main.ts', ...args], {
      env: { ...process.env, JIB_ROOT: paths.root, PATH: paths.root + ':' + process.env.PATH },
      encoding: 'utf8',
      timeout: 60000,
    })
  for (const args of [
    ['cloudflared', 'typo'],
    ['credentials', 'setup'],
    ['ingress', 'typo', '--max-body-size', '33m'],
  ]) {
    const result = run(...args)
    assert.ifError(result.error)
    assert.equal(result.status, 1, result.stderr)
  }
  assert.deepEqual(await configLoad(paths.configFile), cfg)
  for (const args of [
    ['--debug', 'exec', 'demo', 'web'],
    ['exec', '--debug', 'demo'],
  ]) {
    const result = run(...args, '--', 'echo', '--debug', '007')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /exec web echo --debug 007/)
  }
  const add = () => run('add', 'existing', '--repo', 'org/existing', '--env', 'SETTING=value')
  const inspection = add()
  assert.notEqual(inspection.status, 0)
  assert.match(inspection.stderr, /compose/i)
  assert.equal(await readFile(join(local, 'keep'), 'utf8'), 'original')
  await writeFile(join(local, 'docker-compose.yml'), base)
  const build = add()
  assert.notEqual(build.status, 0)
  const calls = await readFile(trace, 'utf8')
  assert.match(calls, / build\n/)
  assert.doesNotMatch(calls, / (?:up|down) /)
  assert.equal(await readFile(join(local, 'keep'), 'utf8'), 'original')
  assert(!existsSync(join(paths.secretsDir, 'existing')))
  await assert.rejects(readlink(join(local, '.env')), { code: 'ENOENT' })
  assert.deepEqual(await configLoad(paths.configFile), cfg)
})
