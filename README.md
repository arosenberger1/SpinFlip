# SpinFlip

A lean, local orchestrator for small teams of AI coding agents: Claude Code, Codex CLI and Cursor CLI. You define a team, the agents wake and hibernate each other and exchange authenticated messages, and you can watch and type into any agent's terminal from a simple web UI. It runs on Linux, or on Windows through WSL2.

Each agent is a CLI running in its own tmux session. SpinFlip starts and stops those sessions, gives each one a session token, carries messages between agents (and to you), and shows every terminal in the browser.

SpinFlip started from the code of [ai-maestro](https://github.com/23blocks-OS/ai-maestro) and is released under the MIT license; see [`LICENSE`](./LICENSE).

- [Requirements](#requirements)
- [Windows: WSL2 setup](#windows-wsl2-setup)
- [Install](#install)
- [Run it](#run-it)
- [First login](#first-login)
- [Create a team](#create-a-team)
- [How agents use `spinflip`](#how-agents-use-spinflip)
- [Memory and context thresholds](#memory-and-context-thresholds)
- [Default start prompt](#default-start-prompt)
- [Where data lives](#where-data-lives)
- [Security model](#security-model)
- [Troubleshooting](#troubleshooting)
- [Development](#development)

## Requirements

- Linux (Ubuntu 22.04 or later), or Windows 10/11 with WSL2 and Ubuntu.
- Node.js 26 or later, and yarn 1.
- tmux 3 or later.
- Build tools for the one native module (`node-pty`): `build-essential` and `python3`. SQLite is built into Node.
- At least one provider CLI, installed and signed in: `claude` (Claude Code), `codex` (Codex CLI) or `cursor-agent` (Cursor CLI). Run each one once by hand first so it is logged in.

The install script checks all of this and prints the `apt` command for anything missing.

## Windows: WSL2 setup

1. In PowerShell: `wsl --install -d Ubuntu`, then restart if asked and create your Linux user.
2. **Keep SpinFlip and your repos on the WSL filesystem** (for example `~/source`), not under `/mnt/c/...`. The Windows filesystem is much slower for git and builds, and file watching is unreliable there. The install script warns if the checkout is under `/mnt/`.
3. To run SpinFlip as a background service, turn systemd on. Add this to `/etc/wsl.conf` (with `sudo`):

   ```ini
   [boot]
   systemd=true
   ```

   Then run `wsl --shutdown` in PowerShell and reopen Ubuntu. Without systemd, run `yarn start` in a terminal instead.
4. **Open the UI from your Windows browser.** SpinFlip listens on `127.0.0.1:1420` inside WSL, and WSL2 forwards localhost ports to Windows, so the login URL works as printed in a browser on Windows.

## Install

```bash
cd ~/source
git clone https://github.com/<owner>/SpinFlip.git
cd SpinFlip
scripts/install.sh
```

The script:
- checks the requirements above;
- runs `yarn install` and `yarn build`;
- links the `spinflip` command into `~/.local/bin`;
- reports which provider CLIs it found.

It never runs `sudo`, and it is safe to run again, for example after `git pull`.

## Run it

**In a terminal:**

```bash
yarn start
```

It listens on http://127.0.0.1:1420 (set `PORT` to change it) and prints a login URL.

**As a service** (a systemd user unit; on WSL this needs `systemd=true`, see above):

```bash
scripts/install.sh --service
sudo loginctl enable-linger "$USER"     # keep it running while you're logged out / no WSL window is open
systemctl --user status spinflip
journalctl --user -t spinflip -f        # logs
scripts/install.sh --remove-service     # undo
```

As a service, the login URL isn't printed, because the journal is kept on disk; run `yarn login-url` instead. Stopping or restarting the service leaves agents' tmux sessions running; see [orphaned sessions](#an-agent-shows-orphaned-after-a-restart).

## First login

At its first start, SpinFlip creates an operator key in `~/.spinflip/operator.key` (readable only by you) and prints a login URL like:

```
Open http://127.0.0.1:1420/login?key=… to log in.
```

Open it once. It sets a login cookie in that browser and takes you to the UI. Print the URL again any time with:

```bash
yarn login-url
```

Treat the URL like a password. The cookie belongs to the host name, so keep using the same one as the URL (`127.0.0.1`, not `localhost`), or log in again on the other.

## Create a team

The left menu lists every agent as a card, grouped under its team with the lead first; agents in no team are under **Unassigned**. Click a group's heading to collapse or expand it (the browser remembers which are collapsed). Clicking a team's heading also selects it for the **Team log** and **Audit** tabs. The middle shows terminals, and the right-hand panel your inbox.

1. **+ Agent** at the top of the left menu (once per agent). The dialog has three steps; **Next** checks each one before moving on, **Back** keeps what you entered, and the steps at the top reopen a step you've finished:
   - **Identity & Configuration:**
     - **Avatar:** optional. Any image; it is cropped to a square.
     - **Name:** lowercase letters, digits and hyphens. It is also the tmux session name and the agent's message address.
     - **Display label:** optional; shown on the card instead of the name.
     - **Provider:** `claude`, `codex` or `cursor`.
     - **Model**, **Permission mode** and **Extra CLI arguments:** optional. Leave them empty for the CLI's defaults.
     - **Team:** optional. The team selected in the left menu is offered. An agent is in one team at most. (Creating the teams first lets you place agents as you create them; otherwise use the team's **Members** window later.)
   - **Working Directory:** the repo it works in, typed or picked in the folder browser. Teammates may share one checkout.
   - **Prompt, Context & Memory:**
     - **Start prompt:** typed into the CLI after every wake (pre-filled with the [default](#default-start-prompt)).
     - **Memory** and **Context threshold:** the agent's own settings, or the global ones (see [Memory and context thresholds](#memory-and-context-thresholds)).

   **Create Agent** on the last step creates it. **Edit** on a card opens the same steps; there you can open any step and **Save** from any of them, and **Delete** is at the bottom left. Choosing another team there moves the agent (the dialog says so first), and **None** takes it out of its team.
2. **+ Team**: give it a name and an optional description. Then use the two icons on the team's bar in the left menu:
   - **Settings** (gear): name, description, the team lead (chosen from its members), the created and updated times, and **Delete**.
   - **Members** (people): every agent is listed. Tick up to 8 to make them members, star one to make it the lead, and give members a free-text **role** (e.g. "Backend", "Reviewer"; at most 32 characters). Search by name or role, or filter to members or non-members. An agent is in one team at most: ticking an agent from another team moves it, after you confirm.

   Each opens its own window with its own Save. A role is only a label: it changes nothing about what the agent may do. It shows on the agent's card, in `spinflip whoami` and `spinflip team`, and in the status line.
3. **Wake** each agent from its card. The status pill goes **Waking** → **Online** once the CLI is ready and the start prompt has been submitted. The bottom right of an online agent's card says what it is doing, read from its terminal every 2 seconds: **Working** (a spinning ring of dots) while a turn runs, **Needs input** (an amber hand) while a permission or question prompt waits for you, and **Ready** (a green check) when it is idle. A hibernated agent shows **Asleep**. The envelope in the top-right corner shows its unread messages, and the gear button edits it.
4. Click an agent's card (anywhere but its buttons) to open its live terminal in a tab, or to switch to that tab if it is already open. You can type into it, and several browser tabs on the same agent stay in sync. A hibernated agent's tab says there is no current session and keeps the last screen; it reconnects by itself when you wake the agent.
5. The right-hand panel has your **Inbox** (messages agents send to `human`), the selected team's message **Team log** and **Audit** log, **Schedules**, the open agent's **Memory** and **Settings**. Use **Compose** to message an agent, `team:<name>`, or yourself. The collapse button at the top right shrinks the panel to a bar of tab icons (the Inbox icon keeps its unread count); click an icon to open the panel on that tab.

## Live status (model and context)

Every agent SpinFlip starts gets a SpinFlip status line in its CLI, in place of whatever your own CLI settings show there:

```text
alice | dev (Backend) | ctx 41% | 2 unread
```

The team is followed by the agent's role in brackets when it has one.

The same script reports the CLI's model and context use to SpinFlip, so the agent's card shows the model the CLI is actually running and a context bar (green, then amber from 60%, red from 85%). The numbers arrive within about a second of changing and the card refreshes every few seconds; they disappear when the agent hibernates.

How each CLI is set up, for SpinFlip's sessions only (your own settings files are never changed):

- **Claude Code:** `claude --settings` with a `statusLine` command.
- **Cursor:** each agent gets its own config folder, `$SPINFLIP_HOME/cursor/<agent>/` (passed as `CURSOR_CONFIG_DIR`). Everything in it links back to your `~/.cursor`, except `cli-config.json`, which is a copy of yours with the status line added and is refreshed at every wake. Your login is not affected. Allowlist entries an agent adds in its session are kept across wakes.
- **Codex:** an MCP status-line provider, using Codex's **experimental** `tui_extensions_statusline` feature (Codex 0.172 or later). If a Codex update changes or removes it, Codex falls back to its own footer and the card simply shows no context bar.

## How agents use `spinflip`

Every session SpinFlip starts has the `spinflip` command on its `PATH` and a session token in its environment. Agents use it to talk to each other and to you:

```text
spinflip whoami                              who am I, my team and my role
spinflip send <to> <subject> <body|->        to: an agent name, team:<name>, or human; "-" reads the body from stdin
spinflip inbox [--unread] [--limit N] [--more <cursor>]
spinflip read <id>                           show a message and mark it read
spinflip reply <id> <body|->
spinflip wake <agent> [--dir <path>]         --dir: run in another directory (e.g. a worktree) for this session only
spinflip hibernate <agent> [--no-summary]    with memory on, saves a checkpoint first (see below)
spinflip restart <agent>                     a fresh session with a new token
spinflip team <name>                         members, their roles and status
spinflip memory save [--checkpoint <id>] [--file <path>]
                                             save a checkpoint (stdin without --file)
spinflip brief                               your latest checkpoint (with memory on) and the unread count
spinflip memory show                         the same as brief
spinflip help
```

Add `--json` for machine-readable output. There is no `--from` option: the server takes the sender from the session token.

When a message arrives for an online agent, SpinFlip types one line into its terminal:

```text
[MESSAGE] From: alice — Build is green — run: spinflip read 3f2c9a1e-…
```

The notice is never typed while the CLI shows a permission or trust prompt, so it can't answer one by accident; it waits and retries for up to 10 minutes. Hibernated agents get no notice, and their messages wait in the inbox.

Each CLI asks before running a command it hasn't been allowed, `spinflip` included, unless you chose a permission mode that skips approvals. Approve `spinflip` once per agent so it can message without you: in Cursor, press Tab on "Add Shell(spinflip) to allowlist" (or add `Shell(spinflip)` to `permissions.allow` in your own `~/.cursor/cli-config.json` for every agent); in Claude Code and Codex, pick the option that allows it from now on rather than just once.

In your own shell, outside a SpinFlip session, `spinflip` exits with `not inside a SpinFlip agent session`. As the operator, use the web UI.

## Scheduled tasks

The **Schedules** tab in the right-hand drawer runs a prompt on an agent at a set time, every day or on the weekdays you pick. Each task has a name, an agent, a time, the days, a time zone, the task prompt and an optional working directory. Its **Active / Disabled** switch pauses it without deleting it, and **Run now** runs it straight away. Only you, the operator, can create, edit or run tasks; agents can't.

What a run does depends on the agent's state when it comes due:

| Agent is | The run |
|---|---|
| Hibernated | Wakes it. The **task prompt replaces the start prompt** for that wake, so the start prompt isn't typed. The task's working directory, if set, is used for that session only. |
| Online | Types the task prompt in once the agent is idle and no permission or question prompt is open, with the same checks as message notices. If that doesn't happen within 30 minutes, the run is recorded as **skipped**. |
| Waking | Waits for the wake to finish, then acts as for online. |
| Exited, orphaned or needs attention | Restarts it with the task prompt in place of the start prompt. A failed restart is recorded as **failed**. |

Task prompts can use the same `${agentName}`, `${workingDirectory}` and `${teams}` variables as start prompts.

**After a run the agent stays awake.** SpinFlip never hibernates it for you; hibernate it yourself when it's done, or have the agent hibernate itself.

**Time zones.** A task's time is in its own time zone, which defaults to your browser's and can be changed in the dialog. 9:00 stays 9:00 local time across daylight-saving changes, whatever zone the server's clock uses (WSL often runs in UTC). A time skipped by the spring-forward change runs at the moment the clocks jump; a time that happens twice in the autumn runs once, the first time.

**Missed runs.** The server checks every 15 seconds. If it wasn't running at a task's time (the PC was off or asleep, or the server was stopped), the most recent missed run is run when it starts again, as **catch-up**, if it is less than an hour late. Anything later is recorded as **missed**, and a backlog is never replayed. Creating, editing or re-enabling a task never fires a time that has already passed today. If a task's previous run is still waiting to type its prompt, the next one is recorded as **skipped**.

**History.** Each task shows its runs (delivered, skipped, missed or failed, with the reason), and every run is also in the audit log. Deleting an agent deletes its tasks (the delete dialog says how many); renaming one keeps them.

## Memory and context thresholds

Two features, each switched on or off by itself in **Settings**, and overridable per agent (agent dialog). For each one, the agent's own setting wins, else the global one.

- **Memory** (on by default): an agent saves **checkpoints** of its work, and every wake fetches the latest one. With memory on, **Hibernate** saves a checkpoint first.
- **Context threshold** (off by default): when an agent's context use reaches the threshold (10–90%, default 75%), SpinFlip **compacts**, **restarts** or **hibernates** it, instead of leaving that to the CLI. The CLIs' own automatic compaction is not changed.

| | Threshold off | Threshold on |
|---|---|---|
| **Memory off** | As before | At the threshold, the CLI compacts; nothing is saved |
| **Memory on** | The CLI manages its own context; checkpoints are saved when the agent chooses and before every hibernate; wakes fetch memory | At the threshold, the agent saves a checkpoint, then SpinFlip compacts, restarts or hibernates it |

The checkpoint time limit is a deadline, not a trigger: it only starts when SpinFlip asks an agent for a checkpoint (at the threshold or for Hibernate with summary) or when an agent wakes, and missing it never stops an agent. SpinFlip never checkpoints on a timer. In **Settings**, **Reset** fills the form with these defaults; nothing changes until **Save Changes**. The theme applies as soon as you pick it.

Restart and hibernate need memory: with memory off, they compact instead, and the agent dialog says so. Compact uses each CLI's own command: `/compact` in Claude Code and Codex, `/summarize` in Cursor. **SpinFlip never restarts or hibernates an agent for context use without a saved checkpoint.**

**How a checkpoint is taken.** SpinFlip waits until the agent is idle, holds its message notices and scheduled prompts, and types one line starting `[SPINFLIP CHECKPOINT chk-…]`. The agent answers with `spinflip memory save --checkpoint chk-…`. SpinFlip checks the save: the right session, every section present, at most 16,000 characters, and no keys or tokens. A rejected save may be fixed once. Only after a good save does the action run, and only on that same session. If no good checkpoint arrives within the time limit (**Time to answer a checkpoint request** in Settings, 5 minutes by default), nothing is restarted or hibernated: the card shows a warning badge, the agent stays online, and the held notices go through. Dismiss the badge with its ×.

**Hibernate.** With memory on, an online agent's **Hibernate** button saves a checkpoint first; the card shows "Saving checkpoint…" until it's done. **Hibernate without summary** in the button's dropdown, `spinflip hibernate <agent> --no-summary`, or `{"summary": false}` in the API hibernates straight away.

**Checkpoints** are Markdown with these sections, in this order (a section may say "None"):

```markdown
## Objective
## Progress
## Decisions
## Failed attempts
## Outstanding work
## Files
## Resume instructions
## Keep
```

**Keep** is for lessons and facts to carry forward: the agent copies the previous checkpoint's Keep section into each new one. Agents can also save a checkpoint whenever they like with `spinflip memory save`. The last 20 per agent are kept (configurable). The **Memory** tab in the right panel lists the checkpoints of the agent whose terminal is open, read-only.

Architecture, coding standards and other project docs stay in the repos, where agents edit them through git; SpinFlip never writes inside a repo.

**At wake**, an agent with memory on that has a checkpoint gets this before its start prompt (or scheduled task prompt): "Before acting on anything else, run `spinflip brief` to fetch your memory." That prints the latest checkpoint and the unread count. If the session hasn't fetched it within the time limit, the card shows a warning badge.

**Loop protection.** If the first report after a compact or restart is still over the threshold (the start prompt may be too big, or the threshold too low), SpinFlip doesn't act again: the card shows a warning, and the trigger re-arms once context use drops below the threshold.

A snippet you can add to a start prompt or an agent's instruction file:

```text
Save your work with `spinflip memory save` (run `spinflip help` for the template)
when you finish a task, and whenever a [SPINFLIP CHECKPOINT <id>] line appears,
answer it with `spinflip memory save --checkpoint <id>`, then stop and wait.
In Keep, copy the previous checkpoint's Keep section and add what you learned.
```

## Default start prompt

The **New agent** dialog fills in this start prompt, which you can edit or clear. It is one line, shown wrapped here, because CLIs differ in whether a typed newline adds a line or submits:

```text
You are ${agentName}, a member of the ${teams} team(s), working in ${workingDirectory}.
Talk to your teammates and the human only through the `spinflip` command
(run `spinflip help`). Check `spinflip inbox --unread` now, and whenever a
[MESSAGE] line appears, read it with `spinflip read <id>`.
When you finish a task, report to your lead with `spinflip send`, and send
questions for the human with `spinflip send human "<subject>" "<body>"`.
Rules: never send as another agent, never read other agents' tokens or
environment, and never type into another agent's terminal (tmux send-keys).
```

Start prompts can use `${agentName}`, `${workingDirectory}` and `${teams}` (the agent's team name). The rules don't stop a deliberately rogue agent (see [Security model](#security-model)), but they keep well-meaning agents from taking shortcuts. Agents created through the API without a `startPrompt` get none.

## Where data lives

Everything is under `~/.spinflip/` (or `$SPINFLIP_HOME`):

| Path | What |
|---|---|
| `agents.json` | Agent definitions |
| `teams.json` | Team definitions: name, description, members, lead and member roles |
| `schedules.json` | Scheduled tasks |
| `settings.json` | Global memory and context-threshold settings |
| `memory/<agent-id>/` | Each agent's checkpoints (Markdown, the last 20) |
| `spinflip.db` | Messages, scheduled-task run history and the audit log (SQLite) |
| `avatars/` | Agent avatars |
| `backups/` | The previous `agents.json` or `teams.json`, saved before each change (the last 20) |
| `operator.key` | Your login key (mode 0600) |

Tokens and live status are kept in memory only.

**Editing the JSON files by hand** is supported:
1. Hibernate the agents you're changing first. Renaming an agent while it is awake counts as a delete plus a create.
2. Edit and save. The server picks up the change within a few seconds.
3. If the file is invalid, the UI shows a red banner with the file, field and reason. The last valid version stays in use, and editing from the UI is disabled until you fix the file. The server never overwrites a broken file.
4. To undo, copy a file back from `backups/`.

## Security model

- The server listens on `127.0.0.1` only and checks the `Host` and `Origin` headers.
- **Agents:** each wake creates a random token bound to that agent and session. It reaches the CLI only through the session's environment: it is never typed into the terminal, and it is removed from tmux's stored environment straight away. Every `spinflip` call sends it, and the server stamps the sender from it. Hibernating, exiting or restarting the server revokes it. Codex is started with `--no-daemon`, so each Codex agent runs its commands with its own token rather than through Codex's shared background server. Codex also saves each session's environment, token included, to `~/.codex/shell_snapshots/`; the token in it stops working when the agent hibernates.
- **You:** the operator key and its login cookie (`HttpOnly`, `SameSite=Strict`). Loading the UI doesn't hand out the cookie. Agent tokens can't use operator-only actions (creating or deleting agents and teams) or the terminal connection.
- **Audit:** every send, wake, hibernate, login and failed sign-in is recorded with who did it. The UI shows it per team.

**Known limit: all agents run as your Linux user.** That stops sessions SpinFlip didn't start, and it stops agents sending as each other by mistake. It does **not** stop a deliberately rogue agent with a shell. Such an agent could read a teammate's token from `/proc/<pid>/environ`, type into a teammate's terminal with `tmux send-keys`, or read `operator.key`. The audit log makes that visible after the fact. Running each agent as its own OS user would close this gap; it is planned but not built yet. Until then, only run agents you would trust with your shell.

## Troubleshooting

### An agent is stuck at `needs-attention`

There are two causes. Open the agent's terminal to see which; the server log also says (lines starting `[wake]`, with details in `[submitWithConfirm]` lines).

- **The CLI didn't become ready in time.** This is usually a first-run prompt waiting for you: "Do you trust this folder?", a login, or an update offer. Click its card to open the terminal, answer the prompt, then press **Restart** on the card.
- **The start prompt was typed but not confirmed as submitted.** If the prompt is still in the input box, press Enter. Once the agent is seen working, it goes back to `online` by itself. Message notices sent in the meantime wait (up to 10 minutes) and are typed then. **Restart** also works.

### An agent shows `orphaned` after a restart

Its tmux session survived a server restart, but its token didn't, because tokens live only in memory. The terminal still works and keeps its scrollback. Press **Restart** for a fresh session with a new token, or **Hibernate** to stop it.

### An agent shows `exited`

The CLI quit back to the shell, or failed to start (wrong binary, bad CLI arguments, not logged in). Open the terminal to see why, fix the agent, then press **Restart**.

### The UI says "Not signed in"

Open the login URL again (`yarn login-url`), using the same host name as before.

### `spinflip` says "not inside a SpinFlip agent session"

You ran it in your own shell. It works only inside sessions SpinFlip started.

### Looking at the tmux sessions directly

SpinFlip uses its own tmux server, so a plain `tmux ls` doesn't show its sessions. Use `tmux -L spinflip ls`, or attach read-only with `tmux -L spinflip attach -r -t <agent>`.

## Development

| Command | What it does |
|---|---|
| `yarn dev` | Server with reload on :1420, plus the UI with hot reload on :5173 |
| `yarn build` | Type-check, then build the UI into `web/dist` |
| `yarn test` | Unit and integration tests (vitest; they use private tmux sockets) |
| `yarn check:ui` | Headless-Chrome checks of the UI (needs `yarn build` and Chrome) |
| `yarn acceptance` | End-to-end acceptance checks, against a throwaway server and fake agents |
| `yarn login-url` | Print the operator login URL |

**Signing in during development:** open the login URL the server prints (it uses port 1420; `yarn login-url` prints it again), then use http://127.0.0.1:5173. The login cookie belongs to the host, not the port, so it is sent through the Vite proxy too.

Setting `SPINFLIP_ENABLE_FAKE_PROVIDER=1` adds a `fake` provider (`bin/fake-agent.mjs`) that imitates a CLI without calling any model. The tests and UI checks use it.

## License

MIT; see [`LICENSE`](./LICENSE). SpinFlip is a fork of [ai-maestro](https://github.com/23blocks-OS/ai-maestro) by 23blocks, and keeps its terminal bridge and several other pieces.
