import { useCallback, useEffect, useRef, useState } from 'react'
import { apiGet } from '@web/api'

export interface Poll<T> {
  data: T | null
  error: unknown
  refresh: () => Promise<void>
}

/**
 * GET `path` now and every `intervalMs`. Pauses while the tab is
 * hidden and refreshes as soon as it's visible again. A null path disables it.
 */
export function usePoll<T>(path: string | null, intervalMs = 3000): Poll<T> {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<unknown>(null)
  const pathRef = useRef(path)
  pathRef.current = path

  const refresh = useCallback(async () => {
    const p = pathRef.current
    if (!p) return
    try {
      const d = await apiGet<T>(p)
      if (pathRef.current === p) {
        setData(d)
        setError(null)
      }
    } catch (err) {
      if (pathRef.current === p) setError(err)
    }
  }, [])

  useEffect(() => {
    setData(null)
    if (!path) return
    void refresh()
    const timer = setInterval(() => {
      if (!document.hidden) void refresh()
    }, intervalMs)
    const onVisible = () => {
      if (!document.hidden) void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [path, intervalMs, refresh])

  return { data, error, refresh }
}
