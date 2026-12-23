# Higgs

This branch packages the published `@earendil-works/pi-roam` server as a Docker image.

- Use the stock `pi-roam server` command and documented configuration only.
- Never patch, fork, monkey-patch, or depend on the internals of Pi Roam or its dependencies.
- If upstream does not support a request, stop and ask. Do not work around it.
- Do not add application code, plugins, or wrapper scripts unless explicitly requested.
- Pin Pi Roam in `package.json` and commit the npm-generated `package-lock.json`.
- Use a rolling Docker base image tag. Use the host’s `/etc/localtime`; don’t set `TZ` or install `tzdata`.
- Never write tests. Run `npm run check` and verify changed behavior manually.
- Do not change `README.md`. Put documentation in `docs/`.
