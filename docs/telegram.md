# Telegram

One Telegram user can chat by text with a private Pi Roam session. The first
direct message creates **Telegram** using Pi's session defaults. The bot reuses
it across restarts. Groups, other users and non-text messages are ignored.

Compose requires a user-managed `.env` in the project root. If it doesn't
exist, copy `.env.example` to `.env`. Both values are required at startup.

Choose a default model in Pi Roam. Create a dedicated bot with @BotFather
(no webhook or other poller). Set `TELEGRAM_BOT_TOKEN` to its token and
`TELEGRAM_USER_ID` to your numeric user ID, not your username or the bot ID.
Only authorize someone you trust with the session's tools.

Make sure `.pi-roam` exists and is writable by the container's `node` user
(UID 1000). Run `docker compose up -d --build` and message the bot. The image
loads the plugin automatically, even with an empty `.pi-roam`.
