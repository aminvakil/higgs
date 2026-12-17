import { resolve } from "node:path";
import { execution } from "./execution.ts";
import { openHiggs } from "./higgs.ts";
import { log } from "./logging.ts";
import { loadModel } from "./models.ts";
import { rethrowTelegram, telegram, TelegramFailure } from "./telegram.ts";

const home = resolve(process.env.HIGGS_HOME || ".pi");
const client = telegram(process.env.TELEGRAM_BOT_TOKEN ?? "", Number(process.env.TELEGRAM_USER_ID));
const { models, agent } = await loadModel(home);

const { bot } = client;
// bot.init retries every HttpError, including malformed responses, indefinitely.
const startupSignal = AbortSignal.timeout(15_000) as Parameters<typeof bot.api.getMe>[0];
bot.botInfo = await bot.api.getMe(startupSignal).catch(rethrowTelegram);
if (!Number.isSafeInteger(bot.botInfo.id) || bot.botInfo.id <= 0) throw new Error("Invalid Telegram getMe result");
await using tools = await execution(home);
const higgs = await openHiggs({
  home, tools, models, agent, telegram: client,
  onReport(report) {
    const task = "task" in report ? report.task : undefined;
    const { error } = report;
    log("error", report.kind, {
      task: task?.kind, id: task?.id,
      extension: "extension" in report ? report.extension : undefined,
      reason: "reason" in report ? report.reason : undefined,
      error: error instanceof TelegramFailure ? error.message : error instanceof Error ? error.name : undefined,
      code: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined,
    });
  },
});

const shutdown = new AbortController();
process.once("SIGINT", () => shutdown.abort());
process.once("SIGTERM", () => shutdown.abort());
client.listen((source, message) => higgs.receive(source, message, shutdown.signal));
try {
  const end = await Promise.race([higgs.closed, client.poll(shutdown.signal)]);
  if (end?.kind === "failed") throw new Error("Durable storage failed", { cause: end.error });
} finally {
  shutdown.abort();
  log("info", "Higgs is stopping");
  await higgs.close().finally(() => models.settleCredentialWrites());
}
