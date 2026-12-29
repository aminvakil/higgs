# Higgs

Higgs is a single-owner Telegram assistant with persistent scheduling.

- Keep Higgs a thin wrapper around `@earendil-works/pi-durable`. Use its native tasks, timers, and SQLite storage.
- Design and review for one user. Don’t optimize for multi-user traffic or synthetic bursts of concurrent uploads.
- Don’t flag or fix race conditions or edge cases the owner is unlikely to encounter.
- The server has a fast connection to Telegram. Don’t report issues that arise only on slow connections between Higgs and Telegram.
- Telegram polling is sequential. The operator ensures one writer per `HIGGS_HOME`. Don’t add locks or queues for hypothetical concurrency.
- Backward compatibility across versions is not required. Don’t add compatibility shims, migrations, or upgrade instructions.
- Persist owner messages before acknowledging them. Preserve deduplication and recovery of schedules and pending replies across restarts.
- Fail fast. Match errors by code, not message. Never silently fall back or report false success.
- Use a rolling Docker base image tag, not a digest. Use the host’s `/etc/localtime`; don’t set `TZ` or install `tzdata`.
- Never write tests. Run `npm run check` and verify changed behavior manually.
- Do not change `README.md`. Document only what users need for initial setup in `docs/setup.md`. Don’t document features, usage, or internals. Read the code to understand how Higgs works.
