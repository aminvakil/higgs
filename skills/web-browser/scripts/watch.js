import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connect, prefix } from "./cdp.js";

const dir = mkdtempSync(prefix);
const target = join(dir, "target");
const chrome = spawn("/usr/bin/chromium", [
  "--headless", "--no-sandbox", "--disable-dev-shm-usage", "--disable-extensions",
  "--no-first-run", "--no-default-browser-check", "--window-size=1280,720",
  "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
  `--user-data-dir=${dir}`, "about:blank",
], { stdio: "ignore" });

function log(file, text) {
  appendFileSync(join(dir, file), text + "\n");
}

async function watch(cdp) {
  writeFileSync(join(dir, "console"), "");
  writeFileSync(join(dir, "network"), "");
  cdp.on("Runtime.consoleAPICalled", ({ type, args }) => {
    log("console", `${type}: ` + args.map(arg => arg.value ?? arg.description).join(" "));
  });
  cdp.on("Runtime.exceptionThrown", ({ exceptionDetails: e }) => log("console", e.exception?.description ?? e.text));
  cdp.on("Network.responseReceived", ({ response }) => log("network", `${response.status} ${response.url}`));
  cdp.on("Network.loadingFailed", ({ errorText }) => log("network", errorText));
  cdp.on("Target.attachedToTarget", ({ sessionId }) => {
    for (const method of ["Runtime.enable", "Network.enable"]) {
      cdp.send(method, {}, sessionId).catch(error => log("console", error.message));
    }
  });
  await cdp.send("Target.setAutoAttach", {
    autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "page" }],
  });
  const { targetInfos } = await cdp.send("Target.getTargets");
  const page = targetInfos.find(t => t.type === "page");
  if (!page) throw new Error("Chromium opened without a tab");
  writeFileSync(target, page.targetId);
  writeFileSync(join(dir, "device.json"), "null");
}

const exited = new Promise(resolve => chrome.once("close", resolve));
try {
  await once(chrome, "spawn");
  const deadline = Date.now() + 15000;
  while (!existsSync(join(dir, "DevToolsActivePort"))) {
    if (chrome.exitCode !== null || chrome.signalCode) throw new Error("Chromium exited during startup");
    if (Date.now() >= deadline) throw new Error("Chromium startup timed out");
    await sleep(100);
  }
  const cdp = await connect(dir);
  await watch(cdp);
  process.send({ id: dir.slice(prefix.length) });
  process.disconnect();
  // Also clean up when a cancelled task never calls stop.js.
  const idle = setInterval(() => {
    if (Date.now() - statSync(target).mtimeMs >= 300000) chrome.kill();
  }, 10000);
  await exited;
  clearInterval(idle);
  cdp.close();
} catch (error) {
  if (process.connected) process.send({ error: error.message });
  if (chrome.pid) chrome.kill();
  await exited;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
