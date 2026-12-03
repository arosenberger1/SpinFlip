import { useEffect, useRef, useState } from 'react'
import { ImagePlus, X } from 'lucide-react'
import { colorFor, initials } from '@web/lib/agent-ui'

export const AVATAR_SIZE = 256

/** Centre-crop an image file to a square and resize it to 256×256 PNG. */
export async function toAvatarPng(file: File): Promise<Blob> {
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('That file is not an image the browser can read'))
      el.src = url
    })
    const side = Math.min(img.naturalWidth, img.naturalHeight)
    const canvas = document.createElement('canvas')
    canvas.width = AVATAR_SIZE
    canvas.height = AVATAR_SIZE
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, AVATAR_SIZE, AVATAR_SIZE)
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not encode the image'))), 'image/png'))
  } finally {
    URL.revokeObjectURL(url)
  }
}

interface Props {
  name: string
  /** URL of the current avatar, if there is one. */
  currentUrl?: string
  /** The new avatar chosen in this form (null = remove the current one; undefined = unchanged). */
  value: Blob | null | undefined
  onChange: (value: Blob | null | undefined) => void
}

/** Pick an image; it is cropped and resized in the browser before upload. */
export default function AvatarUpload({ name, currentUrl, value, onChange }: Props) {
  const input = useRef<HTMLInputElement>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!value) {
      setPreview(null)
      return
    }
    const url = URL.createObjectURL(value)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [value])

  const shown = value === null ? null : (preview ?? currentUrl ?? null)
  return (
    <div className="flex items-center gap-3">
      {shown ? (
        <img src={shown} alt="" className="w-16 h-16 rounded-full object-cover border border-gray-600" />
      ) : (
        <div className={`w-16 h-16 rounded-full flex items-center justify-center text-lg font-semibold ${colorFor(name || '?')}`}>{initials(name || '?')}</div>
      )}
      <div className="flex flex-col gap-1 text-sm">
        <button type="button" className="inline-flex items-center gap-1 text-blue-400 hover:text-blue-300" onClick={() => input.current?.click()}>
          <ImagePlus className="w-4 h-4" /> Choose image…
        </button>
        {shown && (
          <button type="button" className="inline-flex items-center gap-1 text-gray-400 hover:text-gray-200" onClick={() => onChange(null)}>
            <X className="w-4 h-4" /> Remove
          </button>
        )}
        {error && <span className="text-red-400">{error}</span>}
      </div>
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        data-testid="avatar-file"
        onChange={async (e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (!file) return
          setError('')
          try {
            onChange(await toAvatarPng(file))
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
          }
        }}
      />
    </div>
  )
}
