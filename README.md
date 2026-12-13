# Voice Command

[![CI](https://github.com/Webly-Studio-LTD/Voice-Command/actions/workflows/ci.yml/badge.svg)](https://github.com/Webly-Studio-LTD/Voice-Command/actions/workflows/ci.yml)

Voice control for Claude Code. Talk to your Claude Code sessions: a local server with a browser UI
(or a macOS menu-bar app) listens to you, a Claude orchestrator turns what you say into actions,
and Claude Code workers (one per project, via the Agent SDK) do the work and announce when they're
done. Anything risky they try waits for your spoken yes.

![Voice Command: the project board, then a typed question answered from it](docs/demo.gif)

*The project board for some made-up projects, then a command typed into the box (speaking it works
the same way) and the orchestrator's answer.*

## How it works

```
mic → browser speech recognition → server → orchestrator (Claude, tool calling)
                                               ├─ start/send/stop/summarise worker sessions (Agent SDK)
                                               ├─ research worker (read-only, web + Playwright Chrome)
                                               └─ open Terminal / Chrome (osascript, open)
speaker ← browser voice or ElevenLabs/OpenAI TTS ← replies + queued announcements
```

- **Speech to text.** In the browser, Chrome's built-in Web Speech recognition. In the menu-bar app,
  Apple's on-device speech recognition, with echo cancellation so it can hear you over its own voice.
- **Command mapping.** There is no fixed phrase list. The orchestrator (a Claude model, default
  `claude-haiku-5-5`, running through the Agent SDK) gets what you said and picks tools: start, send
  to, interrupt, stop or summarise a worker session; read the project board or every running Claude
  Code session; start a read-only research session; open a Terminal or Chrome; confirm a held action. Spoken project names are matched
  to `config.json` names and aliases, so a mis-heard name still lands.
- **Workers.** Each project's worker is a Claude Code session started through the Agent SDK in that
  project's folder. Their tool calls go through a safety gate (see Safety).
- **Speech out.** The browser's voice by default, or ElevenLabs / OpenAI text-to-speech with an API key.

## Setup

Requirements: macOS (Terminal, Chrome and Obsidian actions use `open`/`osascript`), Node 22 or
later, and Claude Code installed and logged in (`claude`). The orchestrator and workers use your
Claude Code login through the Agent SDK, so no Anthropic API key is needed.

```sh
npm install
cp config.example.json config.json   # then list your own projects
npm start            # http://localhost:4317 — open it in Chrome, click the orb, allow the mic
```

Without a `config.json`, it starts on `config.example.json` and says so. `config.json` is
git-ignored, so your project list stays on your machine.

### Menu-bar app (recommended)

```sh
macos/build.sh --install   # builds "Voice Command.app" into /Applications
open "/Applications/Voice Command.app"
```

A native Swift menu-bar app. It starts the server if it isn't running (logs to
`~/Library/Logs/VoiceCommand/server.log`) and stops it on quit, and listens with Apple's on-device
speech recognition through the mic with echo cancellation, so it can hear you over its own voice.
The panel shows sessions, approvals (Allow/Block), the last reply and a box to type into.

- `⌃⌥Space` toggles the mic from anywhere; `⌃⌥.` stops it talking.
- A floating badge stays visible over full-screen apps (where the menu bar hides): listening,
  live transcript, thinking, what it's saying, sessions working, and Allow/Block when an action
  is waiting. Drag it anywhere; right-click to hide; toggle it in the panel.
- The menu-bar icon shows the state: waveform listening, speaker talking, bubble thinking,
  exclamation bubble when an approval is waiting, mic-slash muted.
- First launch asks for Microphone and Speech Recognition access.
- "Launch at login" is in the panel footer.

Only one client talks at a time: the app claims the speaker when it connects, and a browser tab
takes over while its mic is on.

### Better voices

Optional `.env` in this folder for better voices:

```
ELEVENLABS_API_KEY=...   # then set "voice.tts": "elevenlabs" in config.json
OPENAI_API_KEY=...       # or "voice.tts": "openai"
```

Without a key it falls back to the browser's built-in voice (Daniel, en-GB, by default).

## Project board

The dashboard opens on **Projects**: one card per project in `config.json`. If you keep notes in an
Obsidian vault (`vaultPath`), it reads two notes at the vault's top level:

- `Traffic Light.md` with `## Red`, `## Orange` and `## Green` sections of bullet points. A bullet
  belongs to a project when it names the project (or an alias) or links to one of its notes.
- `Now.md` with `## ` sections of bullet points; a section whose heading says "this week" is shown
  across the top.

Each project can point at its own note with `vault` (relative to `vaultPath`). If that note sits in
a folder of the same name (`Projects/Orchard/Orchard.md`), every note in that folder counts as the
project's. The note's `status:` and `updated:` front matter and its `## Current standing` section
are shown on the card.

Cards are sorted into Red, Orange, Green and No-signal lanes by where the project appears in
`Traffic Light.md`. Each card
shows the vault note's status and age (amber when over three weeks old), the latest paragraph of its
`## Current standing` (click for the whole section), its Traffic Light items, its open `Now.md`
items, git state (branch, uncommitted files, unpushed commits, last commit) and the Claude sessions
running in its folder (click through to them). Buttons start a Claude session with a task, open a
Terminal running `claude`, or open the note in Obsidian. A strip across the top shows this week's
list from `Now.md` and Traffic Light items that don't belong to any one project.

It's read-only on the vault and never reads outside it. Folders listed in `vaultExclude` (relative
to `vaultPath`, any letter case) are never read or listed either: put anything private there.
Symlinks are followed before either check, so a link can't lead out of the vault or into an
excluded folder. Git
ahead/behind is against the last fetch; nothing is fetched. By voice: "what's red?", "what should I work on?", "which projects have unpushed work?".

## Fleet dashboard

The **Sessions** tab of `http://localhost:4317/dashboard`. Open the dashboard from **Dashboard** in
the menu-bar panel (its own window, which can open over full-screen apps) or by right-clicking the badge.

It shows every Claude Code session running on this Mac, not only the ones Voice Command started:
terminal sessions, voice workers and the orchestrator, each with its status (busy/idle), folder,
your last prompt, the tool it's running, its last reply and a recent-tools timeline. Under each
session are its subagents: type, model, description, whether they're running, and what they're
doing now (or what they reported). It refreshes every 2 seconds while open, and only then.

It reads what Claude Code already writes to disk, read-only: `~/.claude/sessions/<pid>.json`
(live processes), each session's transcript under `~/.claude/projects/`, and the `subagents/`
folder beside it. It never reads the `.key` files in `~/.claude/sessions`.

You can ask the same thing by voice: "what are my Claude sessions doing?" or "what's my Orchard
terminal up to?"

## Talking to it

- "Start a session on Orchard to fix the failing tests."
- "What's Lantern doing?" / "Summarise the Tide Tracker session."
- "Tell Orchard to also update the changelog."
- "Interrupt Orchard." / "End the Lantern session."
- "Open a terminal in Tide Tracker." / "Open Orchard's session in Terminal." (attaches `claude --resume`)
- "Research the latest RevenueCat paywall API." / "Open expo.dev in Chrome."
- "What are all my Claude sessions doing?" (includes ones you started in Terminal)

You can also type commands in the box. `M` toggles the mic, `Esc` stops it talking.

It never talks over you: speech waits until you've been quiet for a moment, and starting to speak
cuts it off (barge-in). Worker completions are queued as announcements; replies to you jump the queue.

## Safety

Every worker tool call passes through a `PreToolUse` hook (so permission allow-rules in your
settings can't skip it). These are held until you say yes, or click Allow:

- deleting files (`rm`, `git clean -f`, `find -delete`, `git rm`), `git reset --hard`, `git branch -D`
- `git push` to main/master (including a bare `git push` while on main) and any force push
- production deploys: `vercel --prod`/`promote`, `eas submit`, `eas update`, Netlify/Firebase/Fly/Railway, `npm publish`
- Supabase `db push`/`db reset`/migrations/`functions deploy`; MCP `apply_migration`, write SQL via `execute_sql`
- MCP tools that deploy, buy, delete, merge PRs, push files or send messages

Approval is checked twice: the orchestrator must call `confirm_action`, and the server refuses an
approval unless your own latest words were a clear yes. A model can't approve on your behalf.
Unanswered requests are blocked after `confirmationTimeoutSec` (default 5 minutes).

Research sessions are read-only: web search and fetch, only to public http(s) hosts (each host is
resolved and refused if it points at localhost or a private network). A Playwright browser for
research is off by default (`research.playwright` in config.json): turning it on lets research
navigate and snapshot pages, but redirects and in-page navigation inside the browser aren't
re-checked, so a hostile page could make it load a local address. The host check happens before the fetch, so a
site built to switch its DNS answer in between (DNS rebinding) could still reach a local address;
closing that fully needs an egress proxy.

The command check is a pattern-based safety net, not a sandbox. It catches the usual forms (paths
like `/bin/rm`, `cd` chains, git global options, `sh -c`/`eval`/`node -e` wrappers that mention
anything risky), but code that deletes or pushes without using those words (say, a Python
one-liner calling `shutil.rmtree`) gets through. For hard guarantees, run workers in a sandbox.

## Config

`config.json` (start from `config.example.json`): projects (name, path, aliases for mis-heard names,
optional `vault` note), orchestrator model (default `claude-haiku-5-5` for speed), worker model
(`null` = your Claude Code default), TTS engine, whether research gets a Playwright browser (off by
default; see Safety), and optionally `vaultPath` and `vaultExclude` for the project board.

## Tests

```sh
npm test          # safety rules, approval matching, project name matching, project board
npm run typecheck
```

## Limitations

- **macOS only** for the menu-bar app and for the Terminal, Chrome and Obsidian actions.
- **Speech recognition** in the browser is Chrome's Web Speech API, which sends audio to Google for
  recognition. The menu-bar app's recognition stays on the device.
- **The safety gate is a pattern match, not a sandbox** (see Safety). Run workers in a sandbox if
  you need hard guarantees.
- **Latency.** Every command is a round trip through the orchestrator model, typically a few seconds.
- **One speaker at a time.** Only one client talks; there is no multi-user support.
- **Not built yet:** OpenAI Realtime speech-to-text, and an Anthropic API orchestrator option for
  lower latency when an API key is available.

## Licence

Copyright © 2026 Webly Studio Ltd. All rights reserved. See [LICENSE](LICENSE).
