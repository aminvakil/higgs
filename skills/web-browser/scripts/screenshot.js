import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { withPage } from "./cdp.js";
import { devicePreset } from "./devices.js";

const { values } = parseArgs({
  args: process.argv.slice(3),
  options: { "full-page": { type: "boolean" }, device: { type: "string" }, landscape: { type: "boolean" } },
});
if (values.landscape && !values.device) throw new Error("--landscape requires --device");
const device = values.device && devicePreset(values.device, values.landscape);

await withPage(async (cdp, sessionId) => {
  const params = { format: "png" };
  if (values["full-page"]) {
    const { cssContentSize } = await cdp.send("Page.getLayoutMetrics", {}, sessionId);
    params.captureBeyondViewport = true;
    params.clip = {
      x: 0, y: 0, scale: 1,
      width: Math.max(1, Math.ceil(cssContentSize.width)),
      height: Math.max(1, Math.ceil(cssContentSize.height)),
    };
  }
  const { data } = await cdp.send("Page.captureScreenshot", params, sessionId);
  const path = resolve(`screenshot-${process.argv[2]}-${Date.now()}.png`);
  writeFileSync(path, Buffer.from(data, "base64"), { flag: "wx" });
  console.log(path);
}, { device });
