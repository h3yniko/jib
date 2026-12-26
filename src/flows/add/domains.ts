import type { ParsedDomain } from '@jib/config'
import type { JibError } from '@jib/errors'
import { tuiIsInteractive, tuiPromptSelectResult } from '@jib/tui'

/** Collects per-domain service bindings, prompting only when needed. */
export async function addCollectDomains(
  domains: ParsedDomain[],
  serviceNames: string[],
): Promise<ParsedDomain[] | JibError> {
  // Only Compose knows which profiles and included services will be active.
  if (!tuiIsInteractive()) {
    return domains
  }
  const out: ParsedDomain[] = []
  for (const domain of domains) {
    if (domain.service) {
      out.push(domain)
      continue
    }
    const service =
      serviceNames.length === 1
        ? serviceNames[0]!
        : await tuiPromptSelectResult({
            message: `Which service should handle ${domain.host}?`,
            options: serviceNames.map((name) => ({ value: name, label: name })),
          })
    if (service instanceof Error) {
      return service
    }
    out.push({
      ...domain,
      service,
    })
  }
  return out
}
