# Higgs

This branch packages the published `@earendil-works/pi-roam` server as a Docker image.

- Use the stock `pi-roam server` command and documented configuration only.
- Never patch, fork, monkey-patch, or depend on Pi Roam internals in repository code.
- If upstream does not support a request, explain the limitation and ask what to do. Follow the user's explicit decision.
- These restrictions apply to repository code, not explicitly authorized one-time administrative operations. Direct SQLite queries, data migrations, backups, and service restarts are permitted for those operations. Do not ask for confirmation again when already authorized.
- Do not add application code, plugins, or wrapper scripts unless explicitly requested.
- Pin Pi Roam in `package.json` and commit the npm-generated `package-lock.json`.
- Use a rolling Docker base image tag. Use the host’s `/etc/localtime`; don’t set `TZ` or install `tzdata`.
- Never write tests. Run `npm run check` and verify changed behavior manually.
- Do not change `README.md`. Document only what users need for initial setup in `docs/setup.md`. Don’t document features, usage, or internals. Read the code to understand how Higgs works.
