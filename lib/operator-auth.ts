/**
 * The operator credential.
 *
 * At first start the server writes a random key to $SPINFLIP_HOME/operator.key
 * (mode 0600) and prints a one-time login URL to its own console. Opening
 * `/login?key=…` sets the `sf_op` cookie to HMAC(key), which is stable across
 * restarts and can't be turned back into the key. Loading the UI never hands
 * out the cookie, so an agent can't get it by fetching a page.
 */
import fs from 'fs'
import crypto from 'crypto'
import { getConfig } from '@lib/config'

export const OPERATOR_COOKIE = 'sf_op'
const COOKIE_CONTEXT = 'spinflip-operator-v1'

/** Read the operator key, creating it (0600) if it doesn't exist yet. */
export function ensureOperatorKey(file = getConfig().operatorKeyFile): string {
  try {
    const existing = fs.readFileSync(file, 'utf8').trim()
    if (existing) {
      // Tighten permissions in case the file was copied or hand-made.
      if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600)
      return existing
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  const key = crypto.randomBytes(32).toString('base64url')
  fs.writeFileSync(file, key + '\n', { mode: 0o600 })
  fs.chmodSync(file, 0o600)
  return key
}

/** The `sf_op` cookie value for a key: HMAC-SHA256(key, context), base64url. */
export function operatorCookieValue(key: string): string {
  return crypto.createHmac('sha256', key).update(COOKIE_CONTEXT).digest('base64url')
}

/** Constant-time string equality (hashes first so lengths always match). */
export function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest()
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest()
  return crypto.timingSafeEqual(ha, hb)
}

/** The login URL for a server at `baseUrl`. Print it only to the server console. */
export function loginUrl(baseUrl: string, key: string): string {
  return `${baseUrl}/login?key=${encodeURIComponent(key)}`
}
