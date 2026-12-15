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
section of pi-durable's system prompt includes these instructions for both
Telegram chats and scheduled runs. Edits take effect without a restart.

## Telegram commands

Send `/new` on its own to stop the current request, cancel queued requests, and
start with an empty chat context. Earlier messages stay in SQLite. Scheduled jobs,
completed replies awaiting delivery, workspace files, and preferences are preserved.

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

```sh
npm ci
export HIGGS_HOME="${HIGGS_HOME:-$PWD/.pi}"
mkdir -p -m 700 "$HIGGS_HOME"
cli="$PWD/node_modules/.bin/pi-ai"
(cd "$HIGGS_HOME" && "$cli" login openai-codex)
node --env-file=.env src/main.ts
```

## Docker Compose

Compose mounts `./.pi` at `/home/node/.pi`. Create it before starting Compose
and ensure the container's `node` user (UID/GID 1000:1000) owns it and can
read and write it. If your host UID differs, adjust the bind mount ownership
before login. For `openai-codex`, choose device code. For `openai`, follow the
browser link and paste the final redirect URL at the prompt if needed.

```sh
mkdir -p -m 700 .pi
docker compose pull
docker compose run --rm --no-deps -w /home/node/.pi higgs pi-ai login openai-codex
docker compose up -d
```

The resulting `./.pi/auth.json` is `/home/node/.pi/auth.json` inside the container.
