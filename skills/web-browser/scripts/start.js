import { fork } from "node:child_process";

// A detached watcher keeps Chromium alive between Higgs shell calls.
const watcher = fork(new URL("./watch.js", import.meta.url), {
  detached: true, stdio: "ignore",
});
watcher.once("exit", () => { throw new Error("Browser exited during startup"); });
watcher.once("message", ({ id, error }) => {
  watcher.removeAllListeners("exit");
  watcher.unref();
  if (error) throw new Error(error);
  console.log(id);
});
