import { useEffect, type ReactNode } from 'react'
import { X } from 'lucide-react'

/** A simple centred dialog. Escape or the close button calls onClose. */
export default function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" role="dialog" aria-modal="true" aria-label={title}>
      <div className={`${wide ? 'w-[720px]' : 'w-[480px]'} max-h-[90vh] flex flex-col rounded-lg border border-gray-700 bg-gray-800 shadow-xl`}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-700">
          <h2 className="font-semibold">{title}</h2>
          <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-100" aria-label="Close">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto custom-scrollbar p-4">{children}</div>
      </div>
    </div>
  )
}

export const inputClass =
  'w-full px-2 py-1.5 rounded-sm bg-gray-900 border border-gray-600 text-sm text-gray-100 focus:outline-hidden focus:border-blue-500 disabled:opacity-50'
export const labelClass = 'block text-xs font-medium text-gray-400 mb-1'
export const buttonClass = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-sm text-sm font-medium disabled:opacity-40 disabled:cursor-not-allowed'
export const primaryButton = `${buttonClass} bg-blue-600 hover:bg-blue-500 text-white`
export const secondaryButton = `${buttonClass} bg-gray-700 hover:bg-gray-600 text-gray-100`
export const dangerButton = `${buttonClass} bg-red-700 hover:bg-red-600 text-white`
