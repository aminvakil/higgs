import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx, withAbortSignal, withCancel } from "@earendil-works/chord/context";
import {
  configure, createRegistry, defineDoc, defineExtension, defineTask, Harness, InboxDoc, LiveDoc,
  ResetEntry, ROOT_CONVERSATION_ID, wrapTool, type AgentChange, type HarnessOptions, type SubmissionId,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools, createBashTool } from "@earendil-works/pi-durable/tools";
import { background, completed, delivery, Outbox } from "./delivery.ts";
import { log, logging } from "./logging.ts";
import { backlog, checkTimers, scheduler, timerKind } from "./schedule.ts";
import { personal } from "./skills.ts";
import { fileTool, outgoing, type OwnerMessage, type telegram } from "./telegram.ts";

const shellTimeout = 300;
const timeoutDescription = `Default and maximum timeout: ${shellTimeout} seconds.`;
const Identity = defineDoc<{ botId: number; ownerId: number }>({
  kind: "higgs.identity", scope: "session", version: 1,
  initial: () => ({ botId: 0, ownerId: 0 }), checkpointWhen: () => true,
});

type Options = Pick<HarnessOptions, "models" | "onReport"> & {
  home: string;
  agent: AgentChange;
  telegram: ReturnType<typeof telegram>;
};

export async function openHiggs({ home, models, agent, telegram, onReport }: Options) {
  const botId = telegram.bot.botInfo.id;
  const ownerId = telegram.owner;
  for (const name of ["workspace", "skills", "scripts"]) {
    await mkdir(join(home, name), { recursive: true });
  }
  const workspace = await realpath(join(home, "workspace"));
  const env = new NodeExecutionEnv({
    cwd: workspace,
    shellEnv: { TELEGRAM_BOT_TOKEN: undefined },
  });
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(logging);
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
          ...args, timeout: Math.min(args.timeout ?? shellTimeout, shellTimeout),
        }, api, context),
      };
    })],
  }));
  const instructions = personal(home);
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
    throw new Error(identity
      ? "This Higgs session belongs to a different Telegram bot or owner"
      : "This session predates Telegram identity binding. Use a new Higgs data directory.");
  }

  const sender = outgoing(harness, telegram);
  const reply = delivery(harness, sender.send);
  const scheduling = scheduler(harness, reply);
  registry.install(defineExtension({
    name: "higgs.telegram", tasks: [reply], tools: [fileTool(workspace, sender.sendFile)],
  }));
  registry.install(scheduling);
  await root.configure({ ...agent, cwd: workspace, maxTurns: agent.maxTurns ?? 32 }, ctx);
  // A crash can land between removing a job and marking its timer aborted.
  // Finish those cancellations before any scheduled work can resume.
  const timers = await harness.commit(checkTimers, ctx);
  const { tasks } = await harness.inspect(ctx);
  for (const { record } of tasks) {
    if (record.kind === timerKind && !timers.has(record.id)) await harness.abortTask(record.id, ctx);
  }
  // Settle inputs left behind by a task-only abort before this version.
  const inbox = await harness.snapshot(InboxDoc, root.id, ctx);
  if (inbox?.items.some(item => item.mode !== "write")) {
    const run = (await harness.snapshot(LiveDoc, root.id, ctx))?.run;
    if (!run || (await harness.getTask(run.taskId, ctx))?.abortRequested) await root.abort(ctx);
  }

  // Polling is sequential. Finish admission even if shutdown starts during the commit.
  async function admit(requestId: string, message: OwnerMessage, context = ctx) {
    while (true) {
      context.abortSignal?.throwIfAborted();
      const result = await root.commit(async tx => {
        // admit deduplicates the submission, but we must not create a second delivery either.
        if (await tx.submissionByRequest(root.id, requestId)) return;
        // Conversation abort withdraws the inbox at the mark, not when the run exits.
        const { run } = await tx.doc(LiveDoc, root.id);
        if (run && (await tx.task(run.taskId))?.abortRequested) return { aborting: run.taskId };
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

  // Old versions acknowledged incoming tasks before admission. Replay only those
  // in creation order before installing their handlers (admit itself resumes work).
  const legacy = tasks.map(t => t.record).filter(t => t.kind === "higgs.incoming");
  if (legacy.length) {
    type Incoming = { requestId: string; content: string };
    for (const task of legacy.sort((a, b) => a.id - b.id)) {
      if (task.abortRequested) continue;
      const { requestId, content } = task.input as Incoming;
      await admit(requestId, { type: "input", content });
    }
    const incoming = defineTask<Incoming, { phase: "admit" } | { phase: "finish"; submission: SubmissionId }, null>({
      name: "higgs.incoming", version: 1, initial: () => ({ phase: "admit" }),
      phases: {
        admit: (_, runtime, context) => runtime.commit(() => completed, context),
        finish: (task, runtime, context) => runtime.commit(async tx => {
          await tx.createTask(reply, { submission: task.state.checkpoint.submission }, background);
          return completed;
        }, context),
      },
      abort: (_, runtime, context) =>
        runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    });
    registry.install(defineExtension({ name: "higgs.legacy", tasks: [incoming] }));
  }
  await sender.watchTyping();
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
    async close() {
      try {
        await harness.close(ctx);
      } finally {
        await env.cleanup(ctx);
      }
    },
  };
}
