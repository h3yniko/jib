import { ValidationError } from '@jib/errors'
import type { Domain } from './schema.ts'
export type ParsedDomain = Domain

/** Parse `host=<domain>[,port=<n>][,service=<name>][,ingress=direct|cloudflare-tunnel]`. */
export function configParseDomain(raw: string, fallback: string): ParsedDomain | ValidationError {
  const pairs = new Map<string, string>()
  for (const part of raw.split(',')) {
    const eq = part.indexOf('=')
    if (eq < 1) {
      return new ValidationError(`invalid --domain "${raw}" (expected key=value pairs)`)
    }
    const key = part.slice(0, eq)
    if (!['host', 'port', 'service', 'ingress'].includes(key) || pairs.has(key)) {
      return new ValidationError('Unknown or duplicate domain field: ' + key)
    }
    pairs.set(key, part.slice(eq + 1))
  }

  const host = pairs.get('host')
  if (!host) {
    return new ValidationError(`invalid --domain "${raw}" (missing required "host" key)`)
  }

  const out: ParsedDomain = { host }
  const portStr = pairs.get('port')
  if (portStr !== undefined) {
    const port = Number(portStr)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return new ValidationError(`invalid port in --domain "${raw}" (expected integer 1-65535)`)
    }
    out.port = port
  }

  const service = pairs.get('service')
  if (service) {
    out.service = service
  }

  const ingress = pairs.get('ingress') ?? fallback
  if (ingress !== 'direct' && ingress !== 'cloudflare-tunnel') {
    return new ValidationError(
      `invalid ingress "${ingress}" in --domain "${raw}" (expected direct|cloudflare-tunnel)`,
    )
  }
  if (ingress !== 'direct') {
    out.ingress = ingress
  }
  return out
}

export function configToArray(value: string | string[] | undefined): string[] {
  if (value === undefined) {
    return []
  }
  return Array.isArray(value) ? value : [value]
}
