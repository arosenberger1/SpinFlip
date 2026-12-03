import { useEffect, type FormEvent, type ReactNode } from 'react'
import { X, type LucideIcon } from 'lucide-react'
import { primaryButton, secondaryButton } from './Modal'

interface Props {
  Icon: LucideIcon
  title: string
  subtitle: string
  onClose: () => void
  /** Save; the button is disabled while `canSave` is false or `busy`. */
  onSave: () => void
  canSave: boolean
  busy?: boolean
  saveLabel?: string
  /** Left side of the footer (the Settings modal's Delete). */
  footerLeft?: ReactNode
  /** Shown above the footer, e.g. an error or a confirmation. */
  notice?: ReactNode
  testId: string
  children: ReactNode
}

/**
 * The frame shared by the team modals: an icon tile, title
 * and subtitle, a close button, a scrolling body, and a footer with Cancel and
 * Save. Escape or the close button cancels.
 */
export default function TeamModal({ Icon, title, subtitle, onClose, onSave, canSave, busy, saveLabel = 'Save', footerLeft, notice, testId, children }: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (canSave && !busy) onSave()
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid={testId}
    >
      <form className="w-[760px] max-w-full max-h-[90vh] flex flex-col rounded-xl border border-gray-700 bg-gray-800 shadow-2xl" onSubmit={submit}>
        <header className="flex items-start gap-4 px-6 pt-5 pb-4 border-b border-gray-700">
          <div className="shrink-0 w-12 h-12 rounded-lg border border-blue-500/30 bg-blue-500/15 flex items-center justify-center text-blue-400" aria-hidden>
            <Icon className="w-6 h-6" />
          </div>
          <div className="flex-1 min-w-0 pl-4 border-l border-gray-700">
            <h2 className="text-xl font-semibold text-gray-100">{title}</h2>
            <p className="text-sm text-gray-400 truncate">{subtitle}</p>
          </div>
          <button type="button" onClick={onClose} className="p-1 text-gray-400 hover:text-gray-100" aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </header>
        <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-6 py-5 space-y-5">{children}</div>
        {notice && <div className="px-6 pb-3">{notice}</div>}
        <footer className="flex items-center gap-2 px-6 py-4 border-t border-gray-700">
          <div className="flex-1 min-w-0">{footerLeft}</div>
          <button type="button" className={secondaryButton} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={primaryButton} disabled={!canSave || busy} data-testid="team-modal-save">
            {saveLabel}
          </button>
        </footer>
      </form>
    </div>
  )
}

/** A titled section inside a team modal, with an icon and a line of help. */
export function TeamModalSection({ Icon, title, help, children }: { Icon: LucideIcon; title: string; help?: string; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <div className="flex items-start gap-3">
        <Icon className="w-5 h-5 mt-0.5 shrink-0 text-gray-400" aria-hidden />
        <div>
          <h3 className="font-semibold text-gray-100">{title}</h3>
          {help && <p className="text-sm text-gray-400">{help}</p>}
        </div>
      </div>
      {children}
    </section>
  )
}

/** An error line for a team modal's notice slot. */
export function ModalError({ text }: { text: string }) {
  return text ? (
    <p className="text-sm text-red-400" role="alert">
      {text}
    </p>
  ) : null
}
