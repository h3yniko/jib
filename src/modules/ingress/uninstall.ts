import type { JibError } from '@jib/errors'
import { ingressDefaultBackend } from './backends/index.ts'
import type { IngressHook } from './backends/types.ts'
import { ingressWithLock } from './lock.ts'

/** Runs the default backend uninstall hook when the backend provides one. */
export const ingressUninstall: IngressHook = async (ctx): Promise<JibError | undefined> => {
  return ingressWithLock(ctx.paths, async () => ingressDefaultBackend().uninstall?.(ctx))
}
