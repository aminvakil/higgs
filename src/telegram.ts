import { basename, sep } from "node:path";
import { Bot, BotError, GrammyError, HttpError, InputFile } from "grammy";
import type { Message } from "grammy/types";
import { awaitWithContext, BACKGROUND_CONTEXT as ctx, withAbortSignal } from "@earendil-works/chord/context";
import { defineDoc, defineTool, type ConversationWatch, type Harness } from "@earendil-works/pi-durable";
import { getOrThrow, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { obj, str } from "@earendil-works/pi-schema";
import { log } from "./logging.ts";
import { liveState, progress } from "./progress.ts";

export type OwnerMessage = { type: "input"; content: string } | { type: "new" | "agents" };

export function telegram(token: string, owner: number) {
  if (!token || !Number.isSafeInteger(owner) || owner <= 0) {
    throw new Error("Set TELEGRAM_BOT_TOKEN and a positive numeric TELEGRAM_USER_ID");
  }
  const bot = new Bot(token);
  // grammY declares the older abort-controller type, but accepts native signals.
  type ApiSignal = Parameters<typeof bot.api.sendRichMessage>[3];
  let lastDraft: { key: string; refreshAt: number } | undefined;
  function confirm(message: Message, method: string) {
    if (message?.chat?.id !== owner || !Number.isSafeInteger(message.message_id)) {
      throw new Error(`Invalid Telegram ${method} result`);
    }
    // Any message (including a file or a previous request's reply) clears a live draft.
    lastDraft = undefined;
    log("debug", "Telegram send confirmed", { method, id: message.message_id });
  }
  return {
    bot, owner,
    listen(receive: (id: number | string, message: OwnerMessage) => Promise<void>) {
      bot.on("message:text", async ctx => {
        const { chat, from, message_id, text } = ctx.message;
        if (chat.type !== "private" || chat.id !== owner || from.id !== owner || from.is_bot) return;
        if (!Number.isSafeInteger(message_id) || message_id < 0) throw new Error("Invalid Telegram message ID");
        // Ephemeral messages all have message_id 0. Redeliveries keep their update ID.
        const id = message_id === 0 ? "update:" + ctx.update.update_id : message_id;
        if (ctx.hasCommand("new") && !ctx.match) return receive(id, { type: "new" });
        if (ctx.hasCommand("agents") && !ctx.match) return receive(id, { type: "agents" });
        await receive(id, { type: "input", content: text });
      });
    },
    async poll(signal: AbortSignal) {
      // bot.start retries malformed responses indefinitely, even during deleteWebhook.
      const deadline = (ms: number) => AbortSignal.any([signal, AbortSignal.timeout(ms)]) as ApiSignal;
      let offset = 0;
      try {
        if (await bot.api.deleteWebhook({}, deadline(15_000)) !== true) {
          throw new Error("Invalid Telegram deleteWebhook result");
        }
        const registered = await bot.api.setMyCommands(
          [
            { command: "new", description: "Start a new chat" },
            { command: "agents", description: "Show subagents in this chat" },
          ],
          { scope: { type: "all_private_chats" } }, deadline(15_000),
        );
        if (registered !== true) throw new Error("Invalid Telegram setMyCommands result");
        log("info", "Higgs is listening");
        while (!signal.aborted) {
          const updates = await bot.api.getUpdates({
            offset, timeout: 30, allowed_updates: ["message"],
          }, deadline(45_000));
          if (!Array.isArray(updates)) throw new Error("Invalid Telegram getUpdates result");
          // An empty response confirms the previous batch. After a week idle IDs can restart lower.
          if (!updates.length) offset = 0;
          for (const update of updates) {
            if (signal.aborted) break;
            if (!Number.isSafeInteger(update?.update_id) || update.update_id < offset) {
              throw new Error("Invalid Telegram update ID");
            }
            // The next poll confirms only updates whose admission commit returned.
            await bot.handleUpdate(update);
            offset = update.update_id + 1;
          }
        }
      } catch (error) {
        // Strip middleware context. Only an intentional shutdown may interrupt a
        // poll (grammY wraps fetch aborts) or a wait for admission capacity.
        const cause = error instanceof BotError ? error.error : error;
        const aborted = cause instanceof HttpError && cause.error instanceof Error && cause.error.name === "AbortError";
        if (!signal.aborted || (cause !== signal.reason && !aborted)) rethrowTelegram(cause);
      }
      if (offset) {
        await bot.api.getUpdates({ offset, limit: 1 }, AbortSignal.timeout(5_000) as ApiSignal).catch(rethrowTelegram);
      }
    },
    async draft(id: number, blocks: ReturnType<typeof progress>, signal: AbortSignal) {
      const key = JSON.stringify([id, blocks]);
      if (lastDraft?.key === key && Date.now() < lastDraft.refreshAt) return;
      const message = { blocks, skip_entity_detection: true };
      if (await bot.api.sendRichMessageDraft(owner, id, message, {}, signal as ApiSignal) !== true) {
        throw new Error("Invalid Telegram sendRichMessageDraft result");
      }
      // Telegram expires an idle draft after 30 seconds.
      lastDraft = { key, refreshAt: Date.now() + 20_000 };
    },
    async send(text: string, signal: AbortSignal) {
      confirm(await bot.api.sendRichMessage(owner, { markdown: text }, {}, signal as ApiSignal), "sendRichMessage");
    },
    async sendFile(file: InputFile, signal: AbortSignal) {
      confirm(await bot.api.sendDocument(owner, file, {}, signal as ApiSignal), "sendDocument");
    },
  };
}

const transientCodes = new Set([
  "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENETUNREACH", "EHOSTUNREACH",
]);

// Never expose grammY's payload or the underlying fetch URL to a tool, log or transcript.
export class TelegramFailure extends Error {
  readonly transient: boolean;
  readonly retryAfter?: number;

  constructor(error: GrammyError | HttpError | "deadline") {
    if (error === "deadline") {
      super("Telegram request deadline exceeded");
      this.transient = true;
    } else if (error instanceof GrammyError) {
      const code = error.error_code;
      const after = error.parameters.retry_after;
      super(`Telegram ${error.method} failed (${code})` + (after == null ? "" : `; retry_after=${after}s`));
      this.transient = code === 429 || (code >= 500 && code < 600);
      this.retryAfter = after;
    } else {
      const cause = error.error;
      const code = cause instanceof Error && "code" in cause && typeof cause.code === "string"
        ? cause.code : undefined;
      super(`Telegram transport failed (${code ?? (cause instanceof Error ? cause.name : "unknown")})`);
      this.transient = code !== undefined && transientCodes.has(code);
    }
  }
}

export function rethrowTelegram(error: unknown): never {
  if (error instanceof GrammyError || error instanceof HttpError) throw new TelegramFailure(error);
  throw error;
}

const Cooldown = defineDoc<{ until: number }>({
  kind: "higgs.telegram-cooldown", scope: "session", version: 1,
  initial: () => ({ until: 0 }), checkpointWhen: () => true,
});

// All API sends target one owner. Serialize attempts and persist flood waits even
// when the rate-limited operation was a file upload or the last allowed retry.
export function outgoing(harness: Harness, client: ReturnType<typeof telegram>) {
  let idle = Promise.resolve();
  async function send(request: (signal: AbortSignal) => Promise<void>, signal?: AbortSignal) {
    const previous = idle;
    const turn = Promise.withResolvers<void>();
    // Cancelling a queued upload must not let the next send skip the active one.
    idle = previous.then(() => turn.promise);
    let deadline: AbortSignal | undefined;
    try {
      await awaitWithContext(previous, signal ? withAbortSignal(signal, ctx) : ctx);
      signal?.throwIfAborted();
      const until = (await harness.snapshot(Cooldown, ctx))?.until;
      // Return the deadline so the calling task or tool parks durably, without holding the sender.
      if (until && until > Date.now()) return until;
      // Start before grammY's untyped 500-second timeout.
      deadline = AbortSignal.timeout(60_000);
      await request(signal ? AbortSignal.any([signal, deadline]) : deadline);
    } catch (error) {
      // grammY wraps fetch aborts in HttpError. Shutdown is not a request timeout.
      if (deadline?.aborted && !signal?.aborted && (error instanceof HttpError || error === deadline.reason)) {
        throw new TelegramFailure("deadline");
      }
      if (error instanceof GrammyError && error.error_code === 429) {
        const until = Date.now() + (error.parameters.retry_after ?? 1) * 1000;
        await harness.commit(async tx => { (await tx.doc(Cooldown)).until = until; }, ctx);
      }
      rethrowTelegram(error);
    } finally {
      turn.resolve();
    }
  }

  // Sample the latest view, not every token. Give fast replies a chance to send without a draft.
  function startDraft(watch: ConversationWatch, id: number) {
    const controller = new AbortController();
    let timer = setTimeout(refresh, 300);
    async function refresh() {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3_000)]);
      let delay = 1_000;
      try {
        const until = await send(s => client.draft(id, progress(watch.value), s), signal);
        if (until !== undefined) delay = Math.max(delay, until - Date.now());
      } catch (error) {
        if (controller.signal.aborted) return;
        log("warn", "Telegram draft failed", {
          error: error instanceof TelegramFailure ? error.message : error instanceof Error ? error.name : undefined,
        });
        if (!signal.aborted && !(error instanceof TelegramFailure && error.transient)) return;
        delay = 4_000;
      }
      if (!controller.signal.aborted) timer = setTimeout(refresh, delay);
    }
    return {
      id,
      stop() {
        clearTimeout(timer);
        controller.abort();
      },
    };
  }

  return {
    watchProgress(watch: ConversationWatch) {
      let draft: ReturnType<typeof startDraft> | undefined;
      function update() {
        // Generations change on each tool round; the first input stays the same.
        const id = liveState(watch.value).run?.inputs[0];
        if (id === draft?.id) return;
        draft?.stop();
        draft = id === undefined ? undefined : startDraft(watch, id);
      }
      update();
      watch.start(async () => update());
      void watch.closed.then(() => draft?.stop());
    },
    send: (text: string, signal: AbortSignal) => send(s => client.send(text, s), signal),
    sendFile: (file: InputFile, signal?: AbortSignal) => send(s => client.sendFile(file, s), signal),
  };
}

export function fileTool(env: ExecutionEnv, send: ReturnType<typeof outgoing>["sendFile"]) {
  return defineTool({
    name: "send_file",
    callers: ["model"],
    description: "Send a requested file from the workspace to the owner as a Telegram document.",
    parameters: obj({ path: str() }),
    async execute({ path }, _, context) {
      const file = getOrThrow(await env.canonicalPath(path, context));
      if (!file.startsWith(env.cwd + sep)) throw new Error("Choose a regular file inside the workspace");
      const reader = getOrThrow(await env.openBinaryReader(file, { noFollow: true }, context));
      async function* contents() {
        let offset = 0;
        for (;;) {
          const chunk = getOrThrow(await reader.read(offset, 256 * 1024, context));
          if (!chunk.length) return;
          yield chunk;
          offset += chunk.length;
        }
      }
      try {
        const until = await send(new InputFile(contents(), basename(file)), context.abortSignal);
        if (until !== undefined) return { kind: "sleep", until };
        return { output: [{ type: "text", text: "Sent." }] };
      } finally {
        await reader.close(ctx);
      }
    },
  });
}
