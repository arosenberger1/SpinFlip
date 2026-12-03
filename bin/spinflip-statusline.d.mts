// Types for the helpers tests import from spinflip-statusline.mjs.
import type { StatusReport, StatusReply } from '../shared/types'

export function fromClaudeStyle(payload: unknown): StatusReport
export function fromCodex(state: unknown): StatusReport
export const SEPARATOR: string
export function footerParts(fields: StatusReport, reply: StatusReply | null): string[]
