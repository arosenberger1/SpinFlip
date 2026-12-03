/**
 * The fake provider: bin/fake-agent.mjs, a tiny stand-in for an agent CLI used by
 * integration tests. Only offered when SPINFLIP_ENABLE_FAKE_PROVIDER=1.
 */
import path from 'path'
import { getConfig } from '@lib/config'
import { splitArgs } from '@lib/shell'
import type { ProviderAdapter } from './types'

export const fakeProvider: ProviderAdapter = {
  id: 'fake',
  binary: 'node',
  // cliArgs go to node itself, so a test can force a launch failure with a bad node flag.
  buildCommand: (agent) => ['node', ...splitArgs(agent?.cliArgs), path.join(getConfig().repoRoot, 'bin', 'fake-agent.mjs')],
  programKind: 'fake', // the readline composer has a marker but no frame or status line
  readyTimeoutMs: 10_000,
  exitSequence: [{ text: '/exit' }, { key: 'Enter' }],
  // bin/fake-agent.mjs: reports a third of its context use, and prints `compacted`.
  compactCommand: '/compact',
  permissionModes: [],
  // Anchored to the END of the pane: the prompt is open only while `choice:` is the
  // last line. Once answered, the old prompt text scrolls up and no longer matches.
  blockingPromptPatterns: [/(?:^|\n)Allow this action\? \[1\] Yes \[2\] No(?:\s*\nchoice: ?[12]?)+$/],
}
