/**
 * An on/off switch (`role="switch"`). A button, so Space and Enter toggle it
 * like a click. `field` sets `data-field` for the UI checks.
 */
export default function Toggle({
  checked,
  onChange,
  label,
  field,
  disabled,
}: {
  checked: boolean
  onChange: (on: boolean) => void
  label: string
  field?: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      data-field={field}
      className="group inline-flex items-center gap-3 text-sm text-gray-200 disabled:opacity-50"
    >
      <span
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors group-focus-visible:outline-2 group-focus-visible:outline-blue-400 ${
          checked ? 'bg-blue-600 border-blue-600' : 'bg-gray-700 border-gray-600'
        }`}
        aria-hidden
      >
        <span className={`inline-block h-4.5 w-4.5 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-5.5' : 'translate-x-0.5'}`} />
      </span>
      {label}
    </button>
  )
}
