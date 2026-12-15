import { resolve } from "node:path";
import { openHiggs } from "./higgs.ts";
import { loadModel } from "./models.ts";
import { rethrowTelegram, telegram } from "./telegram.ts";

const home = resolve(process.env.HIGGS_HOME || ".pi");
const client = telegram(process.env.TELEGRAM_BOT_TOKEN ?? "", Number(process.env.TELEGRAM_USER_ID));
const { models, agent } = await loadModel(home);

const { bot } = client;
// bot.init retries every HttpError, including malformed responses, indefinitely.
const startupSignal = AbortSignal.timeout(15_000) as Parameters<typeof bot.api.getMe>[0];
bot.botInfo = await bot.api.getMe(startupSignal).catch(rethrowTelegram);
if (!Number.isSafeInteger(bot.botInfo.id) || bot.botInfo.id <= 0) throw new Error("Invalid Telegram getMe result");
const higgs = await openHiggs({
  home, models, agent, telegram: client,
  onReport(report) {
    console.error(report.kind, "task" in report ? report.task?.kind : "", report.error);
  },
});

const shutdown = new AbortController();
process.once("SIGINT", () => shutdown.abort());
process.once("SIGTERM", () => shutdown.abort());
client.listen((id, text) => higgs.receive(id, text, shutdown.signal));
try {
  const end = await Promise.race([higgs.closed, client.poll(shutdown.signal)]);
  if (end?.kind === "failed") throw new Error("Durable storage failed", { cause: end.error });
} finally {
  shutdown.abort();
  await higgs.close().finally(() => models.settleCredentialWrites());
}
