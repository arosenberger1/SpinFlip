/**
 * Shell quoting for the one place SpinFlip types a command into a shell: the
 * agent launch line at wake. Everything else uses argv arrays.
 */

/** Single-quote one argument so the shell passes it through unchanged. */
export function quoteArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Quote an argv array into one shell command line. */
export function shellQuote(argv: string[]): string {
  return argv.map(quoteArg).join(' ')
}

/**
 * Split an operator-supplied flags string (agent.cliArgs) into argv, honouring
 * single quotes, double quotes and backslash escapes. No expansion of any kind.
 * Throws on an unterminated quote.
 */
export function splitArgs(input: string | undefined | null): string[] {
  if (!input) return []
  const out: string[] = []
  let cur = ''
  let inArg = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < input.length; i++) {
    const c = input[i]
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === '\\')) cur += input[++i]
      else cur += c
    } else if (c === "'" || c === '"') {
      quote = c
      inArg = true
    } else if (c === '\\' && i + 1 < input.length) {
      cur += input[++i]
      inArg = true
    } else if (/\s/.test(c)) {
      if (inArg) out.push(cur)
      cur = ''
      inArg = false
    } else {
      cur += c
      inArg = true
    }
  }
  if (quote) throw new Error('unterminated quote in arguments')
  if (inArg) out.push(cur)
  return out
}
