import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'

/**
 * A large icon, a heading and a line of help, centred in the space it's given:
 * what the terminal area and each right-panel tab show when they have nothing yet.
 */
export default function EmptyState({
  Icon,
  art,
  title,
  children,
  testId,
}: {
  Icon?: LucideIcon
  /** An illustration shown instead of the icon. */
  art?: ReactNode
  title: string
  children?: ReactNode
  testId?: string
}) {
  return (
    <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 p-6 text-center" data-testid={testId ?? 'empty-state'}>
      {art ?? (Icon && <Icon className="w-14 h-14 mb-2 text-gray-500" strokeWidth={1.25} aria-hidden />)}
      <h2 className="text-lg font-semibold text-gray-100">{title}</h2>
      {children && <p className="max-w-md text-sm text-gray-400">{children}</p>}
    </div>
  )
}
