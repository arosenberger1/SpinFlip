/**
 * Secret patterns refused in checkpoints. Returns the names of
 * what matched, never the matched text. SpinFlip session tokens have no prefix,
 * so candidates are checked against the live token table instead.
 */
import { resolveToken } from '@lib/tokens'

const PATTERNS: { name: string; re: RegExp }[] = [
  { name: 'a private key block', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/ },
  { name: 'an AWS access key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'a GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/ },
  { name: 'an Anthropic API key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'an OpenAI API key', re: /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{20,}/ },
  { name: 'a Slack token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  {
    // key=..., token: "...", password=...: a long value made only of key-like characters.
    name: 'a key, token or password assignment',
    re: /\b[A-Za-z0-9_-]*(?:api[_-]?key|secret|token|password|passwd)\s*[:=]\s*["']?[A-Za-z0-9_\-+/]{20,}={0,2}(?=["'\s,;)]|$)/im,
  },
]

const TOKEN_CANDIDATE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g

export function scanSecrets(text: string): string[] {
  const found = PATTERNS.filter((p) => p.re.test(text)).map((p) => p.name)
  for (const m of text.matchAll(TOKEN_CANDIDATE)) {
    if (resolveToken(m[0])) {
      found.push('a SpinFlip session token')
      break
    }
  }
  return found
}
