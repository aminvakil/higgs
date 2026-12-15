import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { sessionDir } from "./cdp.js";
import { DEVICE_PRESETS, devicePreset } from "./devices.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { list: { type: "boolean" }, reset: { type: "boolean" }, landscape: { type: "boolean" } },
});
if (values.list) {
  for (const [name, { title, width, height }] of Object.entries(DEVICE_PRESETS)) {
    console.log(`${name}: ${title}, ${width}x${height}`);
  }
} else {
  const preset = values.reset ? null : devicePreset(positionals[1], values.landscape);
  writeFileSync(join(sessionDir(), "device.json"), JSON.stringify(preset));
}
