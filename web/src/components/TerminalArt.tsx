/**
 * The terminal-window illustration for the empty terminal area: a window with a
 * `>_` prompt on a soft cloud, with a small accent sparkle. Drawn in theme
 * colours, so it follows light and dark.
 */
export default function TerminalArt() {
  return (
    <svg viewBox="0 0 200 150" className="w-48 h-auto mb-2" aria-hidden data-testid="terminal-art">
      <g style={{ fill: 'var(--color-blue-500)' }} opacity="0.1">
        <ellipse cx="100" cy="112" rx="72" ry="24" />
        <circle cx="72" cy="92" r="28" />
        <circle cx="108" cy="78" r="36" />
        <circle cx="140" cy="98" r="24" />
      </g>
      <rect x="58" y="44" width="88" height="68" rx="9" strokeWidth="2.5" style={{ fill: 'var(--color-gray-800)', stroke: 'var(--color-blue-400)' }} />
      <path d="M58 60 H146" strokeWidth="2" style={{ stroke: 'var(--color-blue-400)' }} opacity="0.6" />
      <g style={{ fill: 'var(--color-blue-500)' }}>
        <circle cx="69" cy="52" r="2.6" />
        <circle cx="78" cy="52" r="2.6" />
        <circle cx="87" cy="52" r="2.6" />
      </g>
      <g fill="none" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" style={{ stroke: 'var(--color-blue-500)' }}>
        <path d="M78 74 L90 84 L78 94" />
        <path d="M97 97 H111" />
      </g>
      <g fill="none" strokeWidth="3.5" strokeLinecap="round" style={{ stroke: 'var(--color-accent)' }}>
        <path d="M150 24 L152 34" />
        <path d="M160 30 L155 38" />
        <path d="M166 42 L157 45" />
      </g>
    </svg>
  )
}
