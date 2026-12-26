import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Config } from '@jib/config'
import type { Paths } from '@jib/paths'
import { cloudflaredHasTunnelToken } from './service.ts'
import { CLOUDFLARED_UNIT_PATH } from './templates.ts'

export interface CloudflaredStatus {
  installed: boolean
  configured: boolean
  enabled: boolean
  hasToken: boolean
}

export function cloudflaredInstalled(paths: Paths, unit = CLOUDFLARED_UNIT_PATH) {
  return existsSync(unit) && existsSync(join(paths.cloudflaredDir, 'docker-compose.yml'))
}

/** Configuration is independent of live connectivity. */
export function cloudflaredReadStatus(config: Config, paths: Paths): CloudflaredStatus {
  const enabled = config.modules.cloudflared === true
  const hasToken = cloudflaredHasTunnelToken(paths)
  const installed = cloudflaredInstalled(paths)
  return { installed, configured: installed && enabled && hasToken, enabled, hasToken }
}
