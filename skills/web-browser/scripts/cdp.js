// Headless adaptation of the agent-stuff web-browser scripts.
import { EventEmitter, once } from "node:events";
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDevicePreset } from "./devices.js";

export const prefix = join(tmpdir(), "higgs-web-");

export function sessionDir() {
  const id = process.argv[2];
  if (!/^[a-zA-Z0-9]{6}$/.test(id ?? "")) throw new Error("Pass the session ID printed by start.js");
  const dir = prefix + id;
  const now = new Date();
  utimesSync(join(dir, "target"), now, now);
  return dir;
}

export async function connect(dir) {
  // Chromium writes both the assigned port and the unique browser endpoint.
  const [port, path] = readFileSync(join(dir, "DevToolsActivePort"), "utf8").split("\n");
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  const closed = new AbortController();
  ws.onerror = event => closed.abort(event.error);
  ws.onclose = () => closed.abort(new Error("Chromium disconnected"));
  try {
    await once(ws, "open", { signal: AbortSignal.any([closed.signal, AbortSignal.timeout(5000)]) });
    return new CDP(ws, closed.signal);
  } catch (error) {
    ws.close();
    throw error;
  }
}

class CDP extends EventEmitter {
  id = 0;

  constructor(ws, closed) {
    super();
    this.ws = ws;
    this.closed = closed;
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.id) this.emit(String(msg.id), msg);
      else this.emit(msg.method, msg.params, msg.sessionId);
    };
  }

  async send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    const signal = AbortSignal.any([this.closed, AbortSignal.timeout(30000)]);
    const [msg] = await once(this, String(id), { signal });
    if (msg.error) throw new Error(`${method}: ${msg.error.message}`);
    return msg.result;
  }

  async evaluate(sessionId, expression) {
    const run = async (method, params) => {
      const { result, exceptionDetails } = await this.send(method, params, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result;
    };
    // REPL mode supports statements and top-level await, but a returned promise
    // needs to be awaited before serialization. Never evaluate side effects twice.
    let result = await run("Runtime.evaluate", { expression, replMode: true });
    if (result.subtype === "promise") {
      result = await run("Runtime.awaitPromise", { promiseObjectId: result.objectId, returnByValue: true });
    } else if (result.objectId) {
      result = await run("Runtime.callFunctionOn", {
        objectId: result.objectId, functionDeclaration: "function() { return this; }", returnByValue: true,
      });
    }
    return "value" in result ? result.value : result.unserializableValue;
  }

  close() {
    this.ws.close();
  }
}

export async function withPage(run, { newTab, device } = {}) {
  const dir = sessionDir();
  const cdp = await connect(dir);
  try {
    const target = join(dir, "target");
    if (newTab) {
      const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
      writeFileSync(target, targetId);
    }
    const { sessionId } = await cdp.send("Target.attachToTarget", {
      targetId: readFileSync(target, "utf8"), flatten: true,
    });
    const preset = device ?? JSON.parse(readFileSync(join(dir, "device.json"), "utf8"));
    if (preset) await applyDevicePreset(cdp, sessionId, preset);
    await run(cdp, sessionId);
  } finally {
    cdp.close();
  }
}
