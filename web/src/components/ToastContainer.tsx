import { createPortal } from 'react-dom'
import ToastItem from './Toast'
import type { Toast } from '@web/contexts/ToastContext'

interface ToastContainerProps {
  toasts: Toast[]
  onRemove: (id: string) => void
}

export default function ToastContainer({ toasts, onRemove }: ToastContainerProps) {
  return createPortal(
    <div className="fixed top-4 right-4 z-10000 flex flex-col gap-3 pointer-events-none" style={{ maxWidth: 420 }}>
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onRemove={onRemove} />
      ))}
    </div>,
    document.body,
  )
}
