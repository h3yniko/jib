import { ValidationError } from '@jib/errors'
import type { ConfigEntry, ConfigScope } from './types.ts'

/** Merges config entries by key, rejecting conflicting values. */
export function addMergeConfigEntries(entries: ConfigEntry[]): ConfigEntry[] | ValidationError {
  const merged = new Map<string, ConfigEntry>()
  for (const entry of entries) {
    const existing = merged.get(entry.key)
    if (!existing) {
      merged.set(entry.key, { ...entry })
      continue
    }
    if (existing.value !== entry.value) {
      return new ValidationError(`conflicting values for "${entry.key}"`)
    }
  }
  return [...merged.values()]
}

/** Unions two scopes into the smallest scope that covers both. */
export function addUnionScopes(left: ConfigScope, right: ConfigScope): ConfigScope {
  return left === right ? left : 'both'
}

/** Formats a scope label for interactive add-flow prompts. */
export function addScopeLabel(scope: ConfigScope): string {
  switch (scope) {
    case 'runtime':
      return 'runtime only'
    case 'build':
      return 'build only'
    case 'both':
      return 'build + runtime'
  }
}
