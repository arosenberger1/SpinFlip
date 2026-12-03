import { useEffect, useState, type ReactNode } from 'react'
import { Moon, Settings as SettingsIcon, Sun, type LucideIcon } from 'lucide-react'
import type { Settings } from '@shared/types'
import { CHECKPOINTS_KEPT_RANGE, CHECKPOINT_TIMEOUT_RANGE, DEFAULT_SETTINGS } from '@shared/constants'
import { applyTheme, loadTheme, type Theme } from '@web/lib/theme'
import { apiGet, apiPatch, errorMessage } from '@web/api'
import { inputClass, labelClass, primaryButton, secondaryButton } from './Modal'
import Toggle from './Toggle'
import { ThresholdFields } from './ContextFields'

const THEMES: { id: Theme; label: string; Icon: LucideIcon }[] = [
  { id: 'light', label: 'Light', Icon: Sun },
  { id: 'dark', label: 'Dark', Icon: Moon },
]

/**
 * Settings tab of the right drawer: the
 * theme (remembered per browser, applied at once) and the global memory and
 * context threshold settings, which each agent can
 * override. Reset fills in the defaults; Save Changes saves them.
 */
export default function SettingsPanel({ disabled }: { disabled: boolean }) {
  const [theme, setTheme] = useState<Theme>(loadTheme)
  const choose = (t: Theme) => {
    setTheme(t)
    applyTheme(t)
  }
  const [settings, setSettings] = useState<Settings | null>(null)
  const [saved, setSaved] = useState<Settings | null>(null)
  const [message, setMessage] = useState('')
  useEffect(() => {
    apiGet<Settings>('/api/settings')
      .then((s) => {
        setSettings(s)
        setSaved(s)
      })
      .catch((err) => setMessage(errorMessage(err)))
  }, [])
  const dirty = !!settings && JSON.stringify(settings) !== JSON.stringify(saved)

  async function save() {
    if (!settings) return
    setMessage('')
    try {
      const s = await apiPatch<Settings>('/api/settings', settings)
      setSettings(s)
      setSaved(s)
      setMessage('Saved.')
    } catch (err) {
      setMessage(errorMessage(err))
    }
  }

  const reset = () => {
    if (!settings) return
    setMessage('')
    setSettings({ ...settings, ...DEFAULT_SETTINGS, contextThreshold: { ...DEFAULT_SETTINGS.contextThreshold } })
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col" data-testid="settings-panel">
      <header className="px-4 pt-4 pb-3 border-b border-gray-700">
        <h2 className="flex items-center gap-2 text-lg font-semibold text-gray-100">
          <SettingsIcon className="w-5 h-5" aria-hidden /> Global Settings
        </h2>
        <p className="mt-1 text-xs text-gray-400">Configure appearance, memory, and context policies for SpinFlip.</p>
      </header>
      <div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin p-4 space-y-4">
        <Card title="Theme" help="Agent terminals stay dark in both themes.">
          <div className="inline-flex rounded-md border border-gray-600 overflow-hidden" role="radiogroup" aria-label="Theme">
            {THEMES.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={theme === id}
                data-theme-option={id}
                onClick={() => choose(id)}
                className={`inline-flex items-center gap-1.5 px-4 py-1.5 text-sm ${theme === id ? 'bg-blue-600 text-white' : 'text-gray-300 hover:bg-gray-700'}`}
              >
                <Icon className="w-4 h-4" /> {label}
              </button>
            ))}
          </div>
        </Card>
        {settings && (
          <form
            id="settings-form"
            className="space-y-4"
            data-testid="context-settings"
            onSubmit={(e) => {
              e.preventDefault()
              void save()
            }}
          >
            <Card
              title="Memory"
              help="Agents save checkpoints of their work; every wake fetches the latest checkpoint. Hibernate saves a checkpoint first. Each agent can override this."
            >
              <Toggle checked={settings.memory} onChange={(memory) => setSettings({ ...settings, memory })} label="Memory" field="memory" />
              <div className="grid grid-cols-2 gap-3 items-end">
                <div>
                  <label className={labelClass} htmlFor="settings-timeout">
                    Time to answer a checkpoint request (minutes)
                  </label>
                  <input
                    id="settings-timeout"
                    type="number"
                    min={CHECKPOINT_TIMEOUT_RANGE[0]}
                    max={CHECKPOINT_TIMEOUT_RANGE[1]}
                    className={inputClass}
                    value={settings.checkpointTimeoutMin}
                    onChange={(e) => setSettings({ ...settings, checkpointTimeoutMin: Math.round(Number(e.target.value)) })}
                    aria-describedby="settings-timeout-help"
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="settings-kept">
                    Checkpoints kept per agent
                  </label>
                  <input
                    id="settings-kept"
                    type="number"
                    min={CHECKPOINTS_KEPT_RANGE[0]}
                    max={CHECKPOINTS_KEPT_RANGE[1]}
                    className={inputClass}
                    value={settings.checkpointsKept}
                    onChange={(e) => setSettings({ ...settings, checkpointsKept: Math.round(Number(e.target.value)) })}
                  />
                </div>
              </div>
              <p id="settings-timeout-help" className="text-xs text-gray-500">
                How long an agent has to save a checkpoint SpinFlip asked for, or to fetch its memory after a wake. Nothing is stopped if it misses; the card
                shows a warning.
              </p>
            </Card>
            <Card
              title="Context Threshold"
              help="When an agent's context reaches this threshold, SpinFlip compacts, restarts or hibernates it, saving a checkpoint first when memory is on. Restart and hibernate need memory; without it they compact."
            >
              <ThresholdFields
                value={settings.contextThreshold}
                onChange={(t) => setSettings({ ...settings, contextThreshold: t })}
                idPrefix="settings"
                toggleLabel="Context Threshold"
              />
            </Card>
          </form>
        )}
      </div>
      {settings && (
        <footer className="shrink-0 flex items-center gap-3 px-4 py-3 border-t border-gray-700" data-testid="settings-footer">
          <button
            type="button"
            className={secondaryButton}
            onClick={reset}
            disabled={disabled}
            title="Fill in SpinFlip's defaults; nothing is saved until Save Changes"
          >
            Reset
          </button>
          {message && (
            <span className="text-xs text-gray-400" role="status">
              {message}
            </span>
          )}
          <button type="submit" form="settings-form" className={`${primaryButton} ml-auto`} disabled={disabled || !dirty}>
            Save Changes
          </button>
        </footer>
      )}
    </div>
  )
}

/** One bordered settings card: a title, a line of help and its fields. */
function Card({ title, help, children }: { title: string; help: string; children: ReactNode }) {
  return (
    <section className="space-y-3 rounded-lg border border-gray-700 bg-gray-800/60 p-4">
      <div>
        <h3 className="font-semibold text-gray-100">{title}</h3>
        <p className="mt-1 text-xs text-gray-400">{help}</p>
      </div>
      {children}
    </section>
  )
}
