import type { AgentView } from '@shared/types'
import { colorFor, initials } from '@web/lib/agent-ui'

/** An agent's uploaded avatar, or its initials on a colour from its name; round, or a rounded square on the card. */
export default function AgentAvatar({ agent, size = 'md', square = false }: { agent: AgentView; size?: 'sm' | 'md'; square?: boolean }) {
  const box = `${size === 'sm' ? 'w-8 h-8 text-xs' : 'w-12 h-12 text-base'} ${square ? 'rounded-lg border border-gray-700' : 'rounded-full'}`
  return agent.avatarFile ? (
    <img src={`/api/agents/${agent.id}/avatar?v=${encodeURIComponent(agent.updatedAt)}`} alt="" className={`${box} shrink-0 object-cover`} />
  ) : (
    <div className={`${box} shrink-0 flex items-center justify-center font-semibold ${colorFor(agent.name)}`}>{initials(agent.label || agent.name)}</div>
  )
}
