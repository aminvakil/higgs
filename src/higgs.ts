import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal, withCancel, type Context } from "@earendil-works/chord/context";
import { CODEMODE_OPTIONS_PREFIX, CodemodeSandbox, parseCodemodeSource } from "@earendil-works/pi-codemode";
import {
  configure, createRegistry, defineDoc, defineExtension, Harness, InboxDoc, LiveDoc,
  ResetEntry, ROOT_CONVERSATION_ID, wrapTool, type AgentChange, type HarnessOptions,
} from "@earendil-works/pi-durable";
import { CodemodeStoreDoc, createCodemodeExtension, createCodemodeTool } from "@earendil-works/pi-durable/codemode";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools, createBashTool } from "@earendil-works/pi-durable/tools";
import { background, delivery, Outbox } from "./delivery.ts";
import type { execution } from "./execution.ts";
import { log, logging } from "./logging.ts";
import { backlog, checkTimers, scheduler, timerKind } from "./schedule.ts";
import { personal } from "./skills.ts";
import { fileTool, outgoing, type OwnerMessage, type telegram } from "./telegram.ts";
import { webSearch } from "./web-search.ts";

const timeoutSeconds = 300;
const timeoutDescription = `Default and maximum timeout: ${timeoutSeconds} seconds.`;
const Identity = defineDoc<{ botId: number; ownerId: number }>({
  kind: "higgs.identity", scope: "session", version: 1,
  initial: () => ({ botId: 0, ownerId: 0 }), checkpointWhen: () => true,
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
  registry.install(CodingTools);
  registry.install({ ...createCodemodeExtension(codemode), wraps: [scriptTimeout] });
  registry.install(logging);
  const search = webSearch(agent.model);
  if (search) registry.install(search);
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
  const harness: Harness = await Harness.open(await openNodeSqliteStorage(join(home, "session.sqlite")), {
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
        const abort = report.task.conversationId === ROOT_CONVERSATION_ID
          ? root.abort(ctx)
          : harness.abortTask(report.task.id, ctx);
        onReport?.(report);
        return abort;
      }
      onReport?.(report);
    },
    settings: { afterFailedRun: "continue", stream: { timeoutMs: 120_000 } },
    conversationCreated: async (tx, conversation) => {
      if (conversation.id !== ROOT_CONVERSATION_ID) {
        await configure(tx, conversation.id, { extensions: { remove: [scheduling] } });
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
  registry.install(defineExtension({
    name: "higgs.telegram", tasks: [reply], tools: [fileTool(env, sender.sendFile)],
  }));
  registry.install(scheduling);
  await root.configure({ ...agent, cwd: env.cwd, maxTurns: agent.maxTurns ?? 32 }, ctx);
  // A crash can land between removing a job and marking its timer aborted.
  // Finish those cancellations before any scheduled work can resume.
  const timers = await harness.commit(checkTimers, ctx);
  const { tasks } = await harness.inspect(ctx);
  for (const { record } of tasks) {
    if (record.kind === timerKind && !timers.has(record.id)) await harness.abortTask(record.id, ctx);
  }

  // Polling is sequential. Finish admission even if shutdown starts during the commit.
  async function admit(requestId: string, message: OwnerMessage, context: Context) {
    while (true) {
      context.abortSignal?.throwIfAborted();
      const result = await root.commit(async tx => {
        // admit deduplicates the submission, but we must not create a second delivery either.
        if (await tx.submissionByRequest(root.id, requestId)) return;
        // Conversation abort withdraws the inbox at the mark, not when the run exits.
        const { run } = await tx.doc(LiveDoc, root.id);
        if (run && (await tx.task(run.taskId))?.abortRequested) return { aborting: run.taskId };
        if (message.type === "new") (await tx.doc(CodemodeStoreDoc, root.id)).values = {};
        // The same write as root.reset(), with a request ID and a reply in this commit.
        const submission = await root.admit(tx, message.type === "new"
          ? { type: "write", requestId, entry: { kind: ResetEntry.kind, head: "self" } }
          : { ...message, requestId });
        await tx.createTask(reply, { submission }, background);
        return { submission };
      }, ctx);
      if (result?.aborting === undefined) return result?.submission;
      await harness.waitForTask(result.aborting, context);
    }
  }

  sender.watchProgress(await root.watch(ctx, { min: 12 }));
  harness.resume();

  return {
    closed: harness.closed,
    async receive(messageId: number | string, message: OwnerMessage, signal?: AbortSignal) {
      const context = signal ? withAbortSignal(signal, ctx) : ctx;
      const requestId = "telegram:" + messageId;
      if (message.type === "new") {
        // Check before interrupting: a replay must not stop a newer conversation.
        const fresh = await root.commit(async tx => {
          if (await tx.submissionByRequest(root.id, requestId)) return false;
          const { run } = await tx.doc(LiveDoc, root.id);
          const { items } = await tx.doc(InboxDoc, root.id);
          const outbox = await tx.doc(Outbox);
          outbox.interrupted ??= {};
          for (const id of run?.inputs ?? []) outbox.interrupted[id] = true;
          for (const item of items) if (item.mode !== "write") outbox.interrupted[item.id] = true;
          return true;
        }, context);
        if (!fresh) return;
        // Withdraw queued inputs before the reset, even when they fill the backlog.
        // Background replies and timers survive. Polling won't acknowledge until admit commits.
        await root.abort(ctx);
      }
      while (true) {
        const on = await backlog(harness, context);
        if (!on.length) break;
        const waiter = withCancel(context);
        try {
          await Promise.race(on.map(id => harness.waitForTask(id, waiter.context)));
        } finally {
          waiter.cancel();
        }
      }
      const submission = await admit(requestId, message, context);
      if (submission !== undefined) log("info", "Message received", { id: messageId, submission });
    },
    close: () => harness.close(ctx).finally(() => sandbox.close()),
  };
}
