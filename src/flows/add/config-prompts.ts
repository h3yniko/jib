import type { ComposeService } from '@jib/docker'
import type { JibError } from '@jib/errors'
import {
  tuiIsInteractive,
  tuiNote,
  tuiPromptConfirmResult,
  tuiPromptLinesResult,
  tuiPromptStringOptionalResult,
} from '@jib/tui'
import { addScopeLabel } from './config-entries.ts'
import { addDetectedConfigScopes, addParseEnvEntry, addValidateEnvEntry } from './guided.ts'
import type { ConfigEntry } from './types.ts'

/** Collects one app-wide set of variables after service/domain setup is complete. */
export async function addPromptForConfig(
  composeServices: ComposeService[],
  supplied: ConfigEntry[],
): Promise<ConfigEntry[] | JibError> {
  if (!tuiIsInteractive()) {
    return []
  }
  const suppliedKeys = new Set(supplied.map((entry) => entry.key))
  const detected = [...addDetectedConfigScopes(composeServices)].filter(
    ([key]) => !suppliedKeys.has(key),
  )
  const entries: ConfigEntry[] = []
  if (detected.length > 0) {
    tuiNote(
      [
        'Values are stored once in the app .env file; Compose controls which services use them.',
        ...detected.map(([key, scope]) => `${key}: ${addScopeLabel(scope)}`),
      ].join('\n'),
      'Detected app variables from Compose',
    )
    for (const [key, scope] of detected) {
      const value = await tuiPromptStringOptionalResult({
        message: `Value for ${key} (optional, leave blank to skip)`,
        placeholder: scope === 'build' ? 'https://example.com' : 'secret-or-value',
      })
      if (value instanceof Error) {
        return value
      }
      if (value.length > 0) {
        entries.push({ key, value })
      }
    }
  }
  const additional = await tuiPromptConfirmResult({
    message: 'Add more .env variables for this app?',
    initialValue: false,
  })
  if (additional instanceof Error) {
    return additional
  }
  if (additional) {
    const lines = await tuiPromptLinesResult({
      title: 'Additional app .env variables',
      lines: [
        'Enter additional environment variables as KEY=VALUE, one per line.',
        'New entries are written to the app .env file.',
        'Compose can use the same .env values for runtime environment and build args.',
        'Press Enter on a blank line when finished.',
      ],
      promptLabel: 'var',
      validateLine: addValidateEnvEntry,
    })
    if (lines instanceof Error) {
      return lines
    }
    for (const raw of lines) {
      const entry = addParseEnvEntry(raw)
      if (entry instanceof Error) {
        return entry
      }
      entries.push(entry)
    }
  }
  return entries
}
