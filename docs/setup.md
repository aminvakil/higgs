# First start

Copy `.env.example` to `.env` and set `TELEGRAM_BOT_TOKEN` and your numeric
`TELEGRAM_USER_ID`. Choose one setup below and run it from the repository root.

Higgs requires `$HIGGS_HOME/auth.json` before startup. **Run `pi-ai login` in
the data directory**: the CLI writes `auth.json` in its working directory,
not relative to `HIGGS_HOME`. Keep the file private and the directory writable
so Higgs can save refreshed credentials.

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
before login. Use the device-code option for login inside the container.

```sh
mkdir -p -m 700 .pi
docker compose build
docker compose run --rm --no-deps -w /home/node/.pi higgs pi-ai login openai-codex
docker compose up -d
```

The resulting `./.pi/auth.json` is `/home/node/.pi/auth.json` inside the container.
