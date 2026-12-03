/**
 * An in-memory AgentRuntime for tests that need a CLI the fake provider can't play:
 * an agent CLI reduced to its composer line, which holds typed text and, until a
 * test says otherwise, ignores Enter. Install it with `setRuntime`, and put back a
 * `TmuxRuntime` afterwards.
 */
import type { AgentRuntime } from '@lib/agent-runtime'

/** The composer is `› <text>`, below the lines in `above`. */
export class ComposerRuntime implements AgentRuntime {
  sessions = new Set<string>()
  composer = ''
  above: string[] = ['fake CLI']
  /** Whether Enter submits (clears the composer). */
  enterSubmits = false
  submitted: string[] = []
  /** Every key and text sent after the launch line, in order. */
  sent: string[] = []

  async listSessionNames() {
    return [...this.sessions]
  }
  async sessionExists(name: string) {
    return this.sessions.has(name)
  }
  async paneCurrentCommand(name: string) {
    return this.sessions.has(name) ? 'node' : null
  }
  async createSession(name: string) {
    this.sessions.add(name)
  }
  async killSession(name: string) {
    this.sessions.delete(name)
  }
  async sendText(_name: string, text: string, opts: { enter?: boolean } = {}) {
    if (opts.enter) return // the launch line, typed at the shell
    this.sent.push(text)
    this.composer += text
  }
  async sendKeys(_name: string, ...keys: string[]) {
    for (const k of keys) {
      this.sent.push(k)
      if (k === 'C-u') this.composer = ''
      if (k === 'Enter' && this.enterSubmits) {
        this.submitted.push(this.composer)
        this.composer = ''
      }
    }
  }
  async capturePane() {
    return [...this.above, `› ${this.composer}`, ''].join('\n')
  }
  async unsetEnvironment() {}
  getAttachCommand(name: string) {
    return { command: 'true', args: [name] }
  }
}
