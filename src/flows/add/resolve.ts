import { cloudflaredReadStatus } from '@jib-module/cloudflared'
import { type App, type Config, type Domain } from '@jib/config'
import type { ComposeInspection } from '@jib/docker'
import { type JibError, ValidationError } from '@jib/errors'
import type { Paths } from '@jib/paths'
import { addBuildDraftApp } from './app.ts'
import { addMergeConfigEntries } from './config-entries.ts'
import { addPromptForConfig } from './config-prompts.ts'
import { addCollectDomains } from './domains.ts'
import { addPromptForServices } from './service-prompts.ts'
import type { AddInputs, AddResolveInput, ConfigEntry } from './types.ts'

/** Collects the guided domain and config answers that complete the add plan. */
export async function addCollectGuidedInputs(
  inputs: AddInputs,
  composeServices: ComposeInspection['services'],
): Promise<{ domains: Domain[]; configEntries: ConfigEntry[] } | JibError> {
  const serviceNames = composeServices.map((service) => service.name)
  const domains = await addCollectDomains(inputs.parsedDomains, serviceNames)
  if (domains instanceof Error) {
    return domains
  }
  const guidedDomains = await addPromptForServices(domains, composeServices, inputs.ingressDefault)
  if (guidedDomains instanceof Error) {
    return guidedDomains
  }
  const appEntries = await addPromptForConfig(composeServices, inputs.configEntries)
  if (appEntries instanceof Error) {
    return appEntries
  }
  const configEntries = addMergeConfigEntries([...inputs.configEntries, ...appEntries])
  if (configEntries instanceof Error) {
    return configEntries
  }
  return { domains: guidedDomains, configEntries }
}

/** Builds the fully resolved app config once compose inspection and prompts are done. */
export async function addBuildResolvedApp(
  ctx: { cfg: Config; paths: Paths },
  input: AddResolveInput,
): Promise<App | JibError> {
  const { cfg, paths } = ctx
  const { args, inputs, inspection, guided } = input
  const capabilityError = validateTunnelReadiness(cfg, paths, guided.domains)
  if (capabilityError) {
    return capabilityError
  }
  const parsedApp = addBuildDraftApp(args, inputs)
  if (parsedApp instanceof Error) {
    return parsedApp
  }
  // Port inference requires Compose interpolation and the managed env, both available at reconciliation.
  const needsFiles = !parsedApp.image || inputs.composeRaw || inputs.persistPaths.length
  return {
    ...parsedApp,
    ...(needsFiles ? { compose: inspection.composeFiles } : {}),
    domains: guided.domains,
  }
}

/** Ensures tunnel routes have both desired module enablement and a managed token. */
function validateTunnelReadiness(
  cfg: Config,
  paths: Paths,
  domains: Domain[],
): ValidationError | undefined {
  if (!domains.some((domain) => domain.ingress === 'cloudflare-tunnel')) {
    return undefined
  }
  const status = cloudflaredReadStatus(cfg, paths)
  if (!status.enabled || !status.installed) {
    return new ValidationError(
      'cloudflare tunnel ingress requires a configured tunnel. Run `sudo jib cloudflared setup`',
    )
  }
  if (!status.hasToken) {
    return new ValidationError(
      'cloudflare tunnel ingress requires a tunnel token; run `jib cloudflared setup`',
    )
  }
  return undefined
}
