import { useCallback, useEffect, useState } from 'react'
import { apiGet } from '@web/api'
import { usePoll } from './usePoll'

interface Page<T> {
  items: T[]
  nextCursor: string | null
}

/**
 * A paginated list: the first page (50 rows) is polled; older pages
 * load only on request ("Load older"), by cursor. Never fetches everything.
 */
export function usePagedList<T extends { id: string | number }>(path: string | null, intervalMs = 3000) {
  const first = usePoll<Page<T>>(path, intervalMs)
  const [older, setOlder] = useState<T[]>([])
  const [olderCursor, setOlderCursor] = useState<string | null | undefined>(undefined)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    setOlder([])
    setOlderCursor(undefined)
  }, [path])

  const cursor = olderCursor === undefined ? (first.data?.nextCursor ?? null) : olderCursor
  const loadOlder = useCallback(async () => {
    if (!path || !cursor) return
    setLoading(true)
    try {
      const sep = path.includes('?') ? '&' : '?'
      const page = await apiGet<Page<T>>(`${path}${sep}cursor=${encodeURIComponent(cursor)}`)
      setOlder((o) => [...o, ...page.items])
      setOlderCursor(page.nextCursor)
    } finally {
      setLoading(false)
    }
  }, [path, cursor])

  const seen = new Set<string | number>()
  const items = [...(first.data?.items ?? []), ...older].filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)))
  return { items, hasOlder: !!cursor, loadOlder, loading, refresh: first.refresh, error: first.error, loaded: first.data !== null }
}
