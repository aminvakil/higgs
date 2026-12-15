import { withPage } from "./cdp.js";

const code = process.argv.slice(3).join(" ");
if (!code) throw new Error("Usage: eval.js <session> 'code'");

await withPage(async (cdp, sessionId) => {
  const result = await cdp.evaluate(sessionId, code);
  console.log(typeof result === "object" ? JSON.stringify(result, null, 2) : result);
});
