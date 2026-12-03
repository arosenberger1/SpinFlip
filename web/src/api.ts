/**
 * Typed fetch wrappers for the SpinFlip API. Same-origin cookies
 * carry the operator login; a 401 raises UnauthorizedError so the app can show
 * the sign-in message.
 */

export class UnauthorizedError extends Error {
  constructor() {
    super('Not signed in')
  }
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly field?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
  }
}

async function request<T>(method: string, path: string, body?: unknown, raw?: { data: Blob; contentType: string }): Promise<T> {
  const headers: Record<string, string> = {}
  let payload: BodyInit | undefined
  if (raw) {
    headers['Content-Type'] = raw.contentType
    payload = raw.data
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const res = await fetch(path, { method, headers, body: payload, credentials: 'same-origin' })
  if (res.status === 401) throw new UnauthorizedError()
  const text = await res.text()
  let data: unknown = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }
  if (!res.ok) {
    const e = (data as { error?: { code?: string; message?: string; field?: string; details?: Record<string, unknown> } } | null)?.error
    throw new ApiError(res.status, e?.code ?? `http_${res.status}`, e?.message ?? res.statusText, e?.field, e?.details)
  }
  return data as T
}

export const apiGet = <T>(path: string) => request<T>('GET', path)
export const apiPost = <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {})
export const apiPatch = <T>(path: string, body: unknown) => request<T>('PATCH', path, body)
export const apiPut = <T>(path: string, body: unknown) => request<T>('PUT', path, body)
export const apiDelete = <T>(path: string) => request<T>('DELETE', path)
export const apiPutRaw = <T>(path: string, data: Blob, contentType: string) => request<T>('PUT', path, undefined, { data, contentType })

/** A readable message for any error thrown by the helpers above. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    const extra = Array.isArray(err.details?.errors) ? `: ${(err.details!.errors as string[]).join('; ')}` : ''
    return `${err.message}${extra}`
  }
  return err instanceof Error ? err.message : String(err)
}
