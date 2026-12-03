/**
 * Small HTTP helpers for route handlers. No framework: plain node:http.
 */
import type { IncomingMessage, ServerResponse } from 'http'

/** An error that maps directly to an HTTP response `{error: {code, message}}`. */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** Read the raw request body, failing with 413 once it exceeds `maxBytes`. */
export function readRaw(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    const fail = (err: Error) => {
      if (done) return
      done = true
      reject(err)
    }
    req.on('data', (chunk: Buffer) => {
      if (done) return
      size += chunk.length
      if (size > maxBytes) {
        fail(new HttpError(413, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`))
        req.resume() // drain the rest without buffering it
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', fail)
  })
}

/** Read and parse a JSON body (at most 1 MB by default). An empty body yields `{}`. */
export async function readJson<T = unknown>(req: IncomingMessage, maxBytes = 1_000_000): Promise<T> {
  const raw = await readRaw(req, maxBytes)
  if (raw.length === 0) return {} as T
  try {
    return JSON.parse(raw.toString('utf8')) as T
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body is not valid JSON')
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

export function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } })
}

/** Parse the Cookie header into a name → value map. Malformed pairs are skipped. */
export function parseCookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {}
  const header = req.headers.cookie
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    try {
      out[name] = decodeURIComponent(value)
    } catch {
      out[name] = value
    }
  }
  return out
}

/**
 * Send a lib ServiceResult: success data as the JSON body, or an error as
 * `{error: {code, message, field?, details?}}` with the result's status.
 */
export function sendResult(res: ServerResponse, result: { status: number; data?: unknown }): void {
  const d = result.data as { error?: unknown; message?: unknown; field?: unknown; details?: unknown } | undefined
  if (result.status >= 400 && d && typeof d.error === 'string') {
    const error: Record<string, unknown> = { code: d.error, message: d.message }
    if (d.field) error.field = d.field
    if (d.details) error.details = d.details
    sendJson(res, result.status, { error })
    return
  }
  sendJson(res, result.status, result.data ?? {})
}
