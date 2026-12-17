import {
  configure, defineDoc, defineExtension, defineTask, defineTool, SubmissionSettled,
  type ConversationId, type Cursor, type Harness, type SubmissionId, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { Cron } from "croner";
import { background, completed, type delivery } from "./delivery.ts";
import { log } from "./logging.ts";

type Job = {
  id: string;
  prompt: string;
  when: string;
  next: number | null;
  taskId: TaskId | null;
  failed?: boolean;
};

export const Jobs = defineDoc<{ items: Job[]; tail?: TaskId }>({
  kind: "higgs.jobs",
  scope: "session",
  version: 1,
  initial: () => ({ items: [] }),
  checkpointWhen: () => true,
});

export const timerKind = "higgs.schedule";

// A healthy occurrence removes or replaces its job's task ID in its final commit.
// A dead timer still referenced by a job must be visible as failed, not re-executed.
export async function checkTimers(tx: Tx) {
  const jobs = await tx.doc(Jobs);
  const live = new Set<TaskId>();
  for (const job of jobs.items) {
    if (job.taskId === null) continue;
    const task = await tx.task(job.taskId);
    if (!task || task.state.status === "terminal") {
      if (jobs.tail === job.taskId) delete jobs.tail;
      job.taskId = null;
      job.next = null;
      job.failed = true;
    } else {
      live.add(job.taskId);
    }
  }
  return live;
}

type State =
  | { phase: "wait" }
  | { phase: "due" }
  | { phase: "start" }
  | { phase: "run"; conversation: ConversationId; prompt: string }
  | { phase: "finish"; submission: SubmissionId };

// A scheduled run occupies a slot from child creation until the same commit
// replaces it with its reply. Derive capacity from live tasks, including after restart.
const maxBacklog = 32;
export async function backlog(tx: Tx, reserved = 0) {
  // Count on the admission commit's snapshot so parallel tools can't claim the same slot.
  const ids: TaskId[] = [];
  for (const status of ["pending", "running", "waiting", "sleeping", "completing"] as const) {
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanTasks({ status }, maxBacklog, cursor);
      for (const record of page.items) {
        if (record.kind === timerKind) {
          const phase = (record.state.checkpoint as State | undefined)?.phase;
          if (phase !== "run" && phase !== "finish") continue;
        } else if (record.kind !== "higgs.reply") continue;
        ids.push(record.id);
        if (ids.length >= maxBacklog - reserved) return ids;
      }
      cursor = page.next;
    } while (cursor);
  }
  return [];
}

const timestamp = /^\d{4}-\d\d-\d\dT/;

function nextRun(when: string, now: number) {
  if (timestamp.test(when)) {
    const at = Date.parse(when);
    if (!/(Z|[+-]\d\d:\d\d)$/.test(when) || !(at > now)) {
      throw new Error("Use a future ISO timestamp with Z or an explicit UTC offset");
    }
    // Date.parse normalizes impossible days. Check the local date before applying its offset.
    const day = when.slice(0, 10);
    if (new Date(day).toISOString().slice(0, 10) !== day || when.startsWith("24:", 11)) {
      throw new Error("Invalid calendar date or time");
    }
    return at;
  }
  if (when.split(/\s+/).length !== 5) throw new Error("Use five cron fields or an ISO timestamp");
  const next = new Cron(when, { mode: "5-part" }).nextRun(new Date(now));
  if (!next) throw new Error("Cron expression has no future occurrence");
  return next.getTime();
}

function byDeadline(a: Job, b: Job) {
  return (a.next ?? Infinity) - (b.next ?? Infinity) || (a.taskId ?? 0) - (b.taskId ?? 0);
}

export function scheduler(harness: Harness, reply: ReturnType<typeof delivery>) {
  const timer = defineTask<number, State, null>({
    name: timerKind,
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: (task, runtime, ctx) => runtime.sleepUntil(task.input, { phase: "due" }, ctx),
      due: (task, runtime, ctx) => runtime.commit(async tx => {
        const jobs = await tx.doc(Jobs);
        const job = jobs.items.find(j => j.taskId === task.id);
        if (!job) return completed;
        // Wake order after downtime is not deadline order. Wait for the closest
        // earlier occurrence, then recheck in case that waiter was cancelled.
        let previous: Job | undefined;
        for (const candidate of jobs.items) {
          if (byDeadline(candidate, job) >= 0) continue;
          if (!previous || byDeadline(candidate, previous) > 0) previous = candidate;
        }
        // A removed occurrence can still be draining its owned work.
        const after = previous?.taskId ?? jobs.tail;
        if (after !== undefined && (await tx.task(after))?.state.status !== "terminal") {
          return { status: "waiting", on: [after], policy: "allSettled", checkpoint: { phase: "due" } };
        }
        jobs.tail = task.id;
        return { status: "running", checkpoint: { phase: "start" } };
      }, ctx),
      async start(task, runtime, ctx) {
        return runtime.commit(async tx => {
          const job = (await tx.doc(Jobs)).items.find(j => j.taskId === task.id);
          if (!job) return completed;
          // Leave one slot for the owner to pause or cancel jobs during a flood wait.
          const on = await backlog(tx, 1);
          if (on.length) return { status: "waiting", on, policy: "any", checkpoint: { phase: "start" } };
          const child = await tx.createConversation({ ownership: { kind: "task", taskId: task.id } });
          await configure(tx, child.id, {
            instructions: "This is a scheduled run. Execute the prompt now; do not schedule it again. Your final answer is sent to your owner using Telegram's native Rich Markdown.",
          });
          return {
            status: "running",
            checkpoint: { phase: "run", conversation: child.id, prompt: job.prompt },
          };
        }, ctx);
      },
      async run(task, runtime, ctx) {
        const { conversation, prompt } = task.state.checkpoint;
        const child = await runtime.conversation(conversation, ctx);
        if (!child) throw new Error("Missing scheduled conversation");
        log("debug", "Scheduled run starting", { task: task.id, conversation });
        await runtime.commit(async tx => {
          if (!(await tx.doc(Jobs)).items.some(j => j.taskId === task.id)) return completed;
          const submission = await child.admit(tx, {
            type: "input", requestId: "run", content: prompt, notify: { taskId: task.id, key: "answer" },
          });
          return {
            status: "sleeping", signals: [SubmissionSettled.key("answer")],
            checkpoint: { phase: "finish", submission },
          };
        }, ctx);
      },
      async finish(task, runtime, ctx) {
        log("debug", "Scheduled run settled", { task: task.id, submission: task.state.checkpoint.submission });
        await runtime.commit(async tx => {
          const { items } = await tx.doc(Jobs);
          const index = items.findIndex(j => j.taskId === task.id);
          if (index < 0) return completed;
          await tx.createTask(reply, { submission: task.state.checkpoint.submission }, background);
          const job = items[index];
          if (timestamp.test(job.when)) {
            items.splice(index, 1);
            return completed;
          }
          // One task per occurrence keeps signal history bounded. Skip missed ticks.
          job.next = nextRun(job.when, runtime.now());
          job.taskId = await tx.createTask(timer, job.next, background);
          return completed;
        }, ctx);
      },
    },
    abort: (_, runtime, ctx) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });

  const schedule = defineTool({
    name: "schedule",
    callers: ["model"],
    description: "Manage scheduled prompts. set creates or replaces an id. Supply a self-contained prompt: each run starts a fresh conversation and sends its answer to Telegram. Use a future ISO timestamp with UTC offset or five-field cron in local time. List before editing.",
    parameters: obj({
      action: oneOf(["list", "set", "pause", "resume", "cancel"]),
      id: opt(str({ description: "Short unique job name", minLength: 1 })),
      prompt: opt(str({ minLength: 1 })),
      when: opt(str({ description: "e.g. 2028-05-01T08:00:00Z or 0 8 * * *" })),
    }),
    async execute({ action, id, prompt, when }, api, context) {
      const { text, stop } = await api.commit(async tx => {
        const { items } = await tx.doc(Jobs);
        let stop: TaskId | null = null;
        if (action !== "list") {
          if (!id?.trim()) throw new Error("Specify the job id");
          const index = items.findIndex(j => j.id === id);
          const old = items[index];
          if (action !== "set") {
            if (!old) throw new Error("No such job");
            if (action === "resume" && old.taskId !== null) throw new Error("Job is already active");
            prompt = old.prompt;
            when = old.when;
          }
          if (!prompt?.trim() || !when?.trim()) throw new Error("set requires prompt and when");

          const next = action === "pause" || action === "cancel"
            ? null : nextRun(when.trim(), api.now());
          stop = old?.taskId ?? null;
          if (old) items.splice(index, 1);
          if (action !== "cancel") {
            const taskId = next === null ? null : await tx.createTask(timer, next, background);
            items.push({ id, prompt: prompt.trim(), when: when.trim(), next, taskId });
          }
        }
        const text = JSON.stringify(items.map(({ id, when, prompt, next, failed }) =>
          ({ id, when, prompt, next: failed ? "failed" : next === null ? "paused" : new Date(next).toISOString() })));
        return { text, stop };
      }, context);
      if (stop !== null) {
        // Marking the timer cascades to its conversation. Don't confirm the
        // change until all owned generations and tools have stopped.
        await harness.abortTask(stop, context);
        await api.waitForTask(stop, context);
      }
      return { output: [{ type: "text", text }] };
    },
  });
  return defineExtension({ name: "higgs.scheduler", tools: [schedule], tasks: [timer] });
}
