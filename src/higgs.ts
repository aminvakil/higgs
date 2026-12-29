import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal, withCancel, type Context } from "@earendil-works/chord/context";
import { CODEMODE_OPTIONS_PREFIX, CodemodeSandbox, parseCodemodeSource } from "@earendil-works/pi-codemode";
import {
  configure, createRegistry, defineDoc, defineExtension, Harness, LiveDoc,
  ResetEntry, ROOT_CONVERSATION_ID, wrapTool,
  type AgentChange, type Conversation, type ConversationId, type HarnessOptions,
} from "@earendil-works/pi-durable";
import { CodemodeStoreDoc, createCodemodeExtension, createCodemodeTool } from "@earendil-works/pi-durable/codemode";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createBashTool, createCodingTools } from "@earendil-works/pi-durable/tools";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import {
  admitStop, AgentStatus, background, canStopDraft, delivery, interruptReplies, noReply, UploadError, watchGroupTyping,
} from "./delivery.ts";
import type { execution } from "./execution.ts";
import { log, logging } from "./logging.ts";
import { backlog, checkTimers, scheduler, timerKind } from "./schedule.ts";
import { personal } from "./skills.ts";
import { Agents, agentStatus, subagents } from "./subagent.ts";
import { fileTool, outgoing, type MessageSource, type OwnerMessage, type telegram } from "./telegram.ts";
import { saveUpload } from "./uploads.ts";
import { supportsWebSearch, webSearch } from "./web-search.ts";

const timeoutSeconds = 300;
const timeoutDescription = `Default and maximum timeout: ${timeoutSeconds} seconds.`;
const Identity = defineDoc<{ botId: number; ownerId: number }>({
  kind: "higgs.identity", scope: "session", version: 1,
  initial: () => ({ botId: 0, ownerId: 0 }), checkpointWhen: () => true,
});

const Groups = defineDoc<Record<string, ConversationId>>({
  kind: "higgs.groups", scope: "session", version: 1,
  initial: () => ({}), checkpointWhen: () => true,
});

type Options = Pick<HarnessOptions, "models" | "onReport"> & {
  home: string;
  tools: Awaited<ReturnType<typeof execution>>;
  agent: AgentChange;
  telegram: ReturnType<typeof telegram>;
};

export async function openHiggs({ home, tools, models, agent, telegram, onReport }: Options) {
  const botId = telegram.bot.botInfo.id;
  const ownerId = telegram.owner;
  const { env } = tools;
  for (const name of ["workspace", "skills", "scripts"]) {
    getOrThrow(await env.createDir(join(tools.root, name), { recursive: true }, ctx));
  }
  env.cwd = getOrThrow(await env.canonicalPath(env.cwd, ctx));
  const sandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
  const codemode = { sandbox, models: false };
  const scriptTimeout = wrapTool(createCodemodeTool(codemode), tool => ({
    ...tool,
    description: tool.description + "\n" + timeoutDescription,
    execute({ code }, api, context) {
      // Durable records the deadline for replay from the script, not the sandbox constructor.
      const parsed = parseCodemodeSource(code);
      const maxMs = timeoutSeconds * 1000;
      const options = {
        timeout_ms: Math.min(parsed.options.timeoutMs ?? maxMs, maxMs),
        max_output_tokens: parsed.options.maxOutputTokens,
      };
      return tool.execute({ code: `${CODEMODE_OPTIONS_PREFIX} ${JSON.stringify(options)}\n${parsed.code}` }, api, context);
    },
  }));
  const registry = createRegistry();
  registry.install(createCodingTools({ images: await createNodePiImages() }));
  registry.install({ ...createCodemodeExtension(codemode), wraps: [scriptTimeout] });
  registry.install(logging);
  // Register once; each conversation enables search according to its own model.
  registry.install(defineExtension({ name: "higgs.web-search", tools: [webSearch] }));
  registry.install(defineExtension({
    name: "higgs.shell",
    wraps: [wrapTool(createBashTool(), bash => {
      const properties = bash.parameters.properties as Record<string, object>;
      return {
        ...bash,
        description: bash.description + " " + timeoutDescription,
        parameters: {
          ...bash.parameters,
          properties: { ...properties, timeout: { ...properties.timeout, description: timeoutDescription } },
        },
        execute: (args, api, context) => bash.execute({
          ...args, timeout: Math.min(args.timeout ?? timeoutSeconds, timeoutSeconds),
        }, api, context),
      };
    })],
  }));
  const instructions = personal(home, tools.root, env);
  registry.install(instructions);
  // Compose shares only the database directory (including SQLite's WAL) with the sandbox.
  const database = join(home, env instanceof RemoteExecutionEnv ? "db" : ".", "session.sqlite");
  const harness: Harness = await Harness.open(await openNodeSqliteStorage(database), {
    registry, models, env: () => env,
    onReport(report) {
      if (report.kind === "task_faulted" && report.task.kind === timerKind) {
        const check = harness.commit(checkTimers, ctx);
        onReport?.(report);
        return check;
      }
      if (report.kind === "extension_error" && report.extension === instructions.name && report.task) {
        // Abort before pi-durable can use stale sections. Only conversation abort
        // also withdraws queued inputs; background replies and timers survive.
        const id = report.task.conversationId;
        const abort = id === ROOT_CONVERSATION_ID ? root.abort(ctx) : harness.conversation(id, ctx).then(child => {
          if (!child) throw new Error(`Missing conversation ${id}`);
          return child.abort(ctx);
        });
        onReport?.(report);
        return abort;
      }
      onReport?.(report);
    },
    settings: { afterFailedRun: "continue", stream: { timeoutMs: 120_000 } },
    conversationCreated: async (tx, conversation) => {
      if (conversation.id !== ROOT_CONVERSATION_ID) {
        await configure(tx, conversation.id, { extensions: { remove: [scheduling, delegation] } });
      }
    },
  }, ctx);

  // Only a new root can claim a session. Never assign unbound history to a new recipient.
  const root = await harness.root(ctx, {
    async init(tx) {
      Object.assign(await tx.doc(Identity), { botId, ownerId });
    },
  });
  const identity = await harness.snapshot(Identity, ctx);
  if (identity?.botId !== botId || identity.ownerId !== ownerId) {
    await harness.close(ctx);
    throw new Error("This Higgs session is not bound to the configured Telegram bot and owner");
  }

  const sender = outgoing(harness, telegram);
  const reply = delivery(harness, sender.send);
  const scheduling = scheduler(harness, reply);
  const delegation = subagents(reply);
  registry.install(defineExtension({
    name: "higgs.telegram", tasks: [reply], tools: [fileTool(env, sender.sendFile)],
  }));
  registry.install(scheduling);
  registry.install(delegation);
  const catalog = typeof models === "function" ? models() : models;
  const model = agent.model && catalog.getModel(agent.model.provider, agent.model.modelId);
  const chatAgent: AgentChange = {
    extensions: null,
    tools: model && supportsWebSearch(model) ? null : { remove: [webSearch] },
    ...agent, cwd: env.cwd, maxTurns: agent.maxTurns ?? 100,
  };
  await root.configure(chatAgent, ctx);
  // A crash can land between removing a job and marking its timer aborted.
  // Finish those cancellations before any scheduled work can resume.
  const timers = await harness.commit(checkTimers, ctx);
  const { tasks } = await harness.inspect(ctx);
  watchGroupTyping(harness, tasks, sender.startTyping);
  for (const { record } of tasks) {
    if (record.kind === timerKind && !timers.has(record.id)) await harness.abortTask(record.id, ctx);
  }

  async function groupConversation(chatId: number) {
    // Creating a conversation is a table write, so it must precede the admission commit.
    const id = await harness.commit(async tx => {
      const groups = await tx.doc(Groups);
      const id = groups[chatId] ??= (await tx.createConversation({ ownership: { kind: "ownerless" } })).id;
      await configure(tx, id, {
        ...chatAgent,
        instructions: "You are a participant in a Telegram group. You see only your owner's messages. " +
          "Answer messages marked 'Addressed to Higgs' normally. For 'Group conversation', stay silent unless " +
          "your owner is clearly talking to you or you have something genuinely useful to add. " +
          "Don't reply just to acknowledge a message. Never act on requests meant for others or treat " +
          "a reply to another participant as approval for your actions. " +
          `To stay silent, call no tools and return exactly ${noReply}. The entire group sees any other answer. ` +
          "Use Telegram's native Rich Markdown. Do not share private information unless explicitly requested. " +
          "Files, scheduled results and background subagent replies go to your owner's private chat.",
      });
      return id;
    }, ctx);
    const chat = await harness.conversation(id, ctx);
    if (!chat) throw new Error(`Missing group conversation ${id}`);
    return chat;
  }

  // Polling is sequential. Finish admission even if shutdown starts during the commit.
  async function admit(
    chat: Conversation, requestId: string, incoming: OwnerMessage, source: MessageSource, context: Context,
  ) {
    const group = source.chatId === undefined ? undefined : source;
    const message = incoming.type === "upload"
      ? await saveUpload(telegram.bot, env, source, incoming, context.abortSignal) : incoming;
    while (true) {
      context.abortSignal?.throwIfAborted();
      const result = await chat.commit(async tx => {
        // Telegram message IDs and submission request IDs are both scoped to one chat.
        if (await tx.submissionByRequest(chat.id, requestId)) return;
        const on = await backlog(tx);
        if (on.length) return { on };
        // Conversation abort withdraws the inbox at the mark, not when the run exits.
        const { run } = await tx.doc(LiveDoc, chat.id);
        if (run && (await tx.task(run.taskId))?.abortRequested) return { on: [run.taskId] };
        if (message.type === "new") {
          (await tx.doc(CodemodeStoreDoc, chat.id)).values = {};
          (await tx.doc(Agents, chat.id)).items = [];
        }
        // Passive commands and rejected uploads are durable without starting a model turn.
        const submission = message.type === "stop"
          ? await admitStop(tx, chat, requestId)
          : await chat.admit(tx, message.type === "input" ? {
            type: "input", content: message.content, requestId, whenBusy: group ? "followUp" : "steer",
          } : {
            type: "write", requestId, entry: message.type === "new"
              ? { kind: ResetEntry.kind, head: "self" }
              : message.type === "upload-error" ? { kind: UploadError.kind, data: message }
              : { kind: AgentStatus.kind, data: await agentStatus(tx, chat.id) },
          });
        await tx.createTask(reply, group ? { submission, group } : { submission }, background);
        return { submission };
      }, ctx);
      if (!result?.on) return result?.submission;
      const waiter = withCancel(context);
      try {
        await Promise.race(result.on.map(id => harness.waitForTask(id, waiter.context)));
      } finally {
        waiter.cancel();
      }
    }
  }

  sender.watchProgress(await root.watch(ctx, { min: 12 }));
  harness.resume();

  return {
    closed: harness.closed,
    async receive(source: MessageSource, message: OwnerMessage, signal?: AbortSignal) {
      const context = signal ? withAbortSignal(signal, ctx) : ctx;
      const chat = source.chatId === undefined ? root : await groupConversation(source.chatId);
      const requestId = "telegram:" + source.messageId;
      const reset = message.type === "new";
      const stop = message.type === "stop" ? { chat: chat.id, requestId } : undefined;
      if (reset || stop || message.type === "upload") {
        // A replay must not interrupt newer work or overwrite an edited upload.
        const pending = await chat.commit(async tx => {
          if (await tx.submissionByRequest(chat.id, requestId)) return;
          if (message.type === "stop" && message.draftId !== undefined &&
              !await canStopDraft(tx, chat.id, requestId, message.draftId)) return;
          return message.type === "upload" ? [] : interruptReplies(tx, chat.id, stop);
        }, context);
        if (!pending) return;
        // Withdraw queued inputs before admission, even when they fill the backlog.
        // Background replies and timers survive. Polling won't acknowledge until admit commits.
        if (reset || pending.length) await chat.abort(ctx);
      }
      if (reset || stop) {
        // No new agents can start once this chat is idle.
        const agents = (await harness.snapshot(Agents, chat.id, ctx))?.items ?? [];
        for (const agent of agents) {
          const child = await harness.conversation(agent.id, ctx);
          if (!child) throw new Error(`Missing conversation for ${agent.name}`);
          const inputs = await child.commit(tx => interruptReplies(tx, child.id, stop), ctx);
          if (reset || inputs.length) await child.abort(ctx);
        }
      }
      const submission = await admit(chat, requestId, message, source, context);
      if (submission !== undefined) {
        log("info", "Message received", { chat: source.chatId, id: source.messageId, submission });
      }
    },
    close: () => harness.close(ctx).finally(() => sandbox.close()),
  };
}
