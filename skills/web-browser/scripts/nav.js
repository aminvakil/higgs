import { on } from "node:events";
import { withPage } from "./cdp.js";

const [, , , url, flag] = process.argv;
if (!url || (flag && flag !== "--new")) throw new Error("Usage: nav.js <session> <url> [--new]");

await withPage(async (cdp, sessionId) => {
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Page.setLifecycleEventsEnabled", { enabled: true }, sessionId);
  const events = on(cdp, "Page.lifecycleEvent", {
    signal: AbortSignal.any([cdp.closed, AbortSignal.timeout(30000)]),
  });
  const result = await cdp.send("Page.navigate", { url }, sessionId);
  if (result.errorText) throw new Error(result.errorText);
  if (result.isDownload) throw new Error("URL triggered a download instead of opening a page");
  // Same-document navigations don't start a new loader.
  if (result.loaderId) {
    for await (const [event] of events) {
      if (event.loaderId === result.loaderId && event.name === "DOMContentLoaded") break;
    }
  }
  console.log(await cdp.evaluate(sessionId, "location.href"));
}, { newTab: flag === "--new" });
