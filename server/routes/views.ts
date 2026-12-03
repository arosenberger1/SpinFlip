/** Shapes the API returns for agents and teams (definitions plus live status). */
import type { Agent, AgentView, Team, TeamView } from '@shared/types'
import { HAS_SESSION } from '@shared/constants'
import { getStatus } from '@lib/lifecycle'
import { unreadCount } from '@lib/messages'
import { getLiveStatus } from '@lib/live-status'
import { teamForAgent, getTeam } from '@lib/teams'
import { effectiveContext } from '@lib/context-settings'
import { getFlag } from '@lib/attention'
import { hasOpenCheckpoint } from '@lib/checkpoint'
import { activity } from '@lib/state'

export function agentView(a: Agent): AgentView {
  const status = getStatus(a.id)
  const team = teamForAgent(a.id)
  const role = team?.roles?.[a.id]
  return {
    ...a,
    status,
    ...(team ? { teamId: team.id } : {}),
    ...(role ? { role } : {}),
    effectiveContext: effectiveContext(a),
    ...(getFlag(a.id) ? { attentionReason: getFlag(a.id) } : {}),
    ...(hasOpenCheckpoint(a.id) ? { checkpointPending: true } : {}),
    unread: unreadCount(a.name),
    // Only while there is a session: a session that ended on its own leaves no stale numbers.
    live: HAS_SESSION.includes(status) ? getLiveStatus(a.id) : null,
    ...(status === 'online' && activity.has(a.id) ? { activity: activity.get(a.id) } : {}),
  }
}

export function teamView(team: Team): TeamView {
  const resolved = getTeam(team.id)
  return {
    ...team,
    members: (resolved?.members ?? []).map(agentView),
    unknownMemberIds: resolved?.unknownMemberIds ?? [],
  }
}
