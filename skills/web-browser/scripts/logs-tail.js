import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { sessionDir } from "./cdp.js";

const kind = process.argv[3] ?? "console";
if (!["console", "network"].includes(kind)) throw new Error("Usage: logs-tail.js <session> [console|network]");
const result = spawnSync("tail", ["-n", "50", join(sessionDir(), kind)], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
