/**
 * Sanitize a model name before interpolating into AI_TOOL / local-wake CLI flags
 * (-m / --model). Model names are `[a-zA-Z0-9._-]` only — stricter than programArgs
 * (no spaces, slashes, or shell metacharacters).
 *
 * Shared by Docker AI_TOOL composition (agents-docker-service) and the local
 * tmux wake path (agents-core-service wakeAgentSession) so the two launch
 * subsystems cannot drift (#360).
 *
 * Defense-in-depth: body.model / agent.model is operator-controlled
 * (authenticated), not external input, but unsanitized values with `;`, `"`,
 * `$()`, etc. would otherwise flow into shell-composed command strings.
 */
export function sanitizeModelName(model: string | undefined | null): string {
  if (!model) return ''
  return model.replace(/[^a-zA-Z0-9._-]/g, '')
}
