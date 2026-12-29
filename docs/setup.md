# First start

From the repository root, copy `.env.example` to `.env` and set:

- `TELEGRAM_BOT_TOKEN`: the token from @BotFather (`/newbot`).
- `TELEGRAM_USER_ID`: your numeric Telegram user ID, not the bot’s ID.

Choose one setup below. Both use the default model, `openai-codex/gpt-6.3-astra`.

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

Ensure UID 1000 can write to `.pi`, `.pi/db` and `.sandbox`. Keep only database
files in `.pi/db`: the sandbox can read everything there. Don’t share the
sandbox’s network namespace with other services; it allows passwordless SSH.

Choose **device code** when prompted during login.

```sh
mkdir -p -m 700 .pi .pi/db .sandbox
docker compose pull
docker compose run --rm -w /home/node/.pi higgs pi-ai login openai-codex
docker compose up -d
```
