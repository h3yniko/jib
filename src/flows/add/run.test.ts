import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ConfigSchema, configWrite } from '@jib/config'
import { CancelledError } from '@jib/errors'
import { pathsGetPaths, pathsRepoPath, pathsManagedComposePath } from '@jib/paths'
import { addRun } from './run.ts'

void test('cancellation cleans generated files and only the newly created checkout', async (ctx) => {
  const paths = pathsGetPaths(await mkdtemp(join(tmpdir(), 'jib-add-')))
  ctx.after(() => rm(paths.root, { recursive: true, force: true }))
  const cfg = ConfigSchema.parse({ config_version: 3 })
  assert.equal(await configWrite(paths.configFile, cfg), undefined)
  const repo = pathsRepoPath(paths, 'demo', 'local')
  for (const existing of [false, true]) {
    if (existing) {
      await mkdir(repo, { recursive: true })
      await writeFile(join(repo, 'docker-compose.generated.yml'), 'user file')
    }
    const signal = { cancelled: false }
    const result = await addRun(
      {
        cfg,
        paths,
        signal,
        configFile: paths.configFile,
        appName: 'demo',
        draftApp: { repo: 'local', image: 'redis:7', branch: 'main', domains: [] },
        args: {},
        inputs: {
          repo: 'docker://redis:7',
          ingressDefault: 'direct',
          persistPaths: [],
          parsedDomains: [],
          configEntries: [],
          healthChecks: [],
        },
      },
      {
        onStateChange(state) {
          if (state === 'compose_inspected') {
            signal.cancelled = true
          }
        },
      },
    )
    assert(result instanceof CancelledError)
    assert.equal(existsSync(pathsManagedComposePath(paths, 'demo')), false)
    assert.equal(existsSync(repo), existing)
  }
  assert.equal(await readFile(join(repo, 'docker-compose.generated.yml'), 'utf8'), 'user file')
})
