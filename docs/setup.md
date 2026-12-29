# First start

Copy `.env.example` to `.env` and set `TELEGRAM_BOT_TOKEN` and your numeric
`TELEGRAM_USER_ID`. Choose one setup below and run it from the repository root.

## How Higgs should behave

Put standing instructions in `$HIGGS_HOME/AGENTS.md`. With Compose or the
local defaults, that's `./.pi/AGENTS.md`, not the repository's `AGENTS.md`.
For example:

```markdown
- Lead with the answer. Keep replies short unless I ask for details.
- If a request is ambiguous, ask one clarifying question before acting.
- Tell me what you verified and what you're unsure about.
```

Higgs reads this optional file before each model request. The `<preferences>`
section of pi-durable's system prompt includes these instructions for
Telegram chats, subagents and scheduled runs. Edits take effect without a restart.

## Web access

With OpenAI Codex, OpenAI Responses or Anthropic Messages, Higgs offers
`web-search` in chats, subagents and scheduled runs. It uses the calling
agent’s model and credentials for a separate request with just the query
and optional purpose.
The provider must support native web search. Its usage and fees apply.

The Compose sandbox includes the `web-browser` skill for interactive pages and
screenshots. The scripts use Node.js's built-in WebSocket client to control
headless Chromium through the DevTools Protocol. Each session has a temporary
profile and closes after five minutes of inactivity. Screenshots stay in the
workspace. Bundled skills live in `/opt/higgs/skills`; a personal skill in
`./.sandbox/skills` with the same name takes precedence.

## Codemode

In chats and scheduled runs, Higgs can use JavaScript to combine tool calls and
filter their results. Each script runs in a QuickJS worker with a 256 MiB heap
limit and a five-minute deadline, including time spent waiting for tools.
File and shell calls use the same local or SSH environment as direct calls.
Scripts can also use `web-search` when available. The model must call
`schedule`, `subagent` and `send_file` directly, outside scripts.

## Telegram uploads

Send Higgs a photo, video, audio file, voice message or document, with or
without a caption. For example, caption a screenshot “What went wrong?” or send
a CSV and ask about it in the next message. Each attachment is a separate
message, even in albums.

Higgs saves the largest photo Telegram provides. To preserve the original,
send it as a file. Higgs can download files up to 20 MB.
Uploads stay in per-message directories under `workspace/uploads/` across
restarts and `/new`. The model receives the caption and workspace path. It
can read text and, with a vision model, inspect images. The Docker sandbox
includes `ffmpeg` so Higgs can extract frames or audio from videos.

Ask Higgs to send an image as a photo to see it inline in your private chat
(up to 10 MB). Telegram may compress photos. To keep the original, ask for a
document instead (up to 50 MB).

## Telegram groups

In groups and supergroups, Higgs accepts text and the same uploads as in
private chats from `TELEGRAM_USER_ID` only. For a direct answer, mention
Higgs, reply to it, or use `/ask@YourBotName question`. This also works in
captions. On other messages, Higgs stays quiet unless it thinks
you're addressing it or it has something useful to add. Each message still
uses a model turn, even when Higgs chooses silence (`NO_REPLY`). If that turn
fails, Higgs reports the error privately unless you addressed it directly.
When you reply to someone else, Higgs sees that you're replying to another
participant, but not their message or your selected quote.

To let Telegram deliver ordinary messages, send `/setprivacy` to @BotFather,
select your bot, choose **Disable**, then remove and re-add it to existing
groups. With privacy mode enabled, use `/ask@YourBotName question` or reply to
one of Higgs's messages.

Everyone in the group can see the final reply. Higgs uses the same `AGENTS.md`,
skills, tools, workspace and schedules as in your private chat. Shell access
includes private chat history. Files, scheduled results and background subagent
replies go to your private chat, not the group.

Each group has its own conversation, subagents and codemode store, shared
across its topics. Use `/agents@YourBotName` to list that group's subagents,
`/stop@YourBotName` to stop work without resetting the group, or
`/new@YourBotName` to reset only that group.

## Telegram activity

In private chats, reply to a message from Higgs or yourself to refer back to
it. Higgs sees your selected quote or, if you didn't select one, the earlier
message's text, rich content or caption.

While Higgs works on your private message, one Telegram draft updates in place.
It shows the model's streamed text, tool names and arguments, recent output,
and failures. Long inputs and outputs are shortened. The final reply replaces
the draft; the activity isn't saved as extra chat messages. Scheduled runs
send only their final replies. In groups, Higgs shows a typing indicator in
the originating chat or topic only for mentions, replies to Higgs and `/ask`.

On clients that still show **Send** during a private draft, such as Telegram
Desktop, send another message or attachment to steer Higgs without stopping it.
Higgs picks it up after the current tool round and sends one combined reply.
If Higgs finishes before another tool round, it answers the new message separately.

## Subagents

Ask Higgs to delegate work to named subagents. For example:

- “Use two subagents to compare rail and bus routes. Give me one recommendation.”
- “Start a background agent named Hotels to find rooms near the station.”
- “Tell Hotels to focus on rooms under €100.” To queue a follow-up instead of
  steering the current work, say “After Hotels finishes, ask it about breakfast.”
- “Wait for Hotels and summarize its findings.” Or “Stop Hotels.”

By default Higgs waits for the results and answers once. Background agents
send labeled replies directly to Telegram, without a second model pass. Higgs
can retrieve the latest result with `wait`. Further messages to an agent keep
its previous delivery mode by default. To change modes, ask for a separate
follow-up or wait until the agent is idle. Stopping cancels current and queued
work without forgetting the agent.

Background work shares the Telegram delivery limit with scheduled jobs and
chat replies. If accepting more work would use the last slot reserved for
you, Higgs declines the delegation. Retry once deliveries resume.

Each agent gets a fresh conversation and keeps its own history across restarts.
It shares the workspace and preferences. The main chat transcript isn't in its
context, but agents with shell access in Compose can query it in `/history`.
Agents inherit the model and thinking level unless you specify a different
available `provider/modelId` and supported level at creation. Model usage applies
separately.

Agents default to `read` and, when available, `web-search`. Higgs can select a
different tool list at creation, including `codemode`, `bash`, `edit` and `write`.
Shell access can change files. Agents cannot use `send_file`, schedule jobs or
spawn more agents. Scheduled runs cannot delegate.

## Private Telegram commands

Send `/agents` on its own to see names, activity, models and thinking levels
without a model request, even while Higgs is working.

Send `/stop` on its own to cancel active and queued requests in this chat,
including work delegated to subagents. Higgs keeps the chat context, agent
list and codemode store. On supported Telegram clients, the **Stop** button
on a live draft does the same thing. On Android, it replaces **Send** while
the draft is active.

Send `/new` on its own to stop the same work and start with an empty chat
context, agent list and codemode store. Earlier messages stay in SQLite.

Both commands preserve scheduled jobs, completed replies awaiting delivery,
workspace files and preferences.

## Logging

Set `LOG_LEVEL` in `.env`. Each level includes the ones above it:

- `error`: runtime failures and unanswered inputs
- `warn`: failed tools, abnormal model responses and delivery retries
- `info` (default): startup, shutdown, accepted messages and completed replies
- `debug`: model requests, token counts, tool calls and outcomes, scheduled runs
  and individual Telegram send confirmations

Logs omit message content, tool arguments and tool output. Restart the local
process or run `docker compose up -d` to apply changes. With Compose, follow
the logs with `docker compose logs -f higgs`.

## Model and login

Higgs defaults to `openai-codex/gpt-6.3-astra` with high thinking. To switch
models, edit `$HIGGS_HOME/settings.json` (`./.pi/settings.json` with Compose).
For **Sign in with ChatGPT**, use `login openai` instead of `login openai-codex`
below and set:

```json
{
  "defaultProvider": "openai",
  "defaultModel": "gpt-6.3-astra",
  "defaultThinkingLevel": "high"
}
```

Run `pi-ai login` in the data directory: it writes `auth.json` there.
Skip login for API keys. Pi also reads optional custom providers from
`models.json`. Keep these files private and trusted.

## Local (Node.js 24.12+)

Direct Node.js runs are **not sandboxed**. Tools run as your user and can read
`auth.json`. Use Compose for isolation.

```sh
npm ci
export HIGGS_HOME="${HIGGS_HOME:-$PWD/.pi}"
mkdir -p -m 700 "$HIGGS_HOME"
cli="$PWD/node_modules/.bin/pi-ai"
(cd "$HIGGS_HOME" && "$cli" login openai-codex)
node --env-file=.env src/main.ts
```

## Docker Compose

Before starting Compose, make `./.pi` and `./.pi/db` writable by Higgs's `node`
user and `./.sandbox` by the sandbox's `devel` user (both UID 1000). Adjust
ownership if your host UID differs. For `openai-codex`, choose
device code. For `openai`, follow the browser link and paste the final redirect
URL at the prompt if needed.

```sh
mkdir -p -m 700 .pi .pi/db .sandbox
docker compose pull
docker compose run --rm -w /home/node/.pi higgs pi-ai login openai-codex
docker compose up -d
```

The resulting `./.pi/auth.json` is `/home/node/.pi/auth.json` inside Higgs.

### Arch Linux sandbox

Higgs shares the sandbox's Docker network namespace. SSH listens only on
their shared `127.0.0.1`, not on the Docker bridge or a host port. **Any process
in that namespace can log in as `devel` without a password or client key.**
Don't share it with other services. Both containers have outbound internet.
If SSH fails, Higgs never runs tools locally.

- The sandbox mounts `./.pi/db` read-only at `/history`. Any sandbox process,
  including subagents and scheduled runs, can read the full database with
  `sqlite3 -readonly /history/session.sqlite`. This includes messages from
  before `/new`, tool inputs and outputs, and task state. The directory mount
  includes the live SQLite WAL. Keep only database files there.
- The rest of `./.pi` and the variables from `.env` are available only to Higgs.
- `./.sandbox` mounts at `/home/devel`. It keeps the workspace, skills and
  scripts across container recreation. Higgs accesses them through pi-env
  over SSH for both chat and scheduled runs.
- The Arch image includes Chromium, Node.js, `ffmpeg` and `yt-dlp`.
  The `devel` user has passwordless sudo to install other packages with `pacman`.
  Those additions survive a restart but not container recreation.
