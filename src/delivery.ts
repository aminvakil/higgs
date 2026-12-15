import { contentText } from "@earendil-works/pi-ai";
import {
  AssistantEntry, defineDoc, defineTask, LiveDoc, ResetEntry,
  type Harness, type SubmissionId, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import { log } from "./logging.ts";
import { TelegramFailure, type outgoing } from "./telegram.ts";

export const Outbox = defineDoc<{ tail?: TaskId; interrupted?: Record<string, true> }>({
  kind: "higgs.outbox", scope: "session", version: 1,
  initial: () => ({}), checkpointWhen: () => true,
});
type Reply = { submission: SubmissionId };
type State =
  | { phase: "settle" }
  | { phase: "wait"; after: TaskId }
  | { phase: "send"; offset: number; retries: number };
const firstChunk = { phase: "send", offset: 0, retries: 0 } as const;
export const completed = { status: "terminal", outcome: { status: "completed", result: null } } as const;
export const background = { ownership: { kind: "conversation" }, background: true } as const;

async function replySource(tx: Tx, id: SubmissionId) {
  const result = await tx.submission(id);
  if (result?.type === "input") return result;
  if (result?.type === "write" && result.status === "done" && await tx.entry(ResetEntry, result.entry)) return result;
  throw new Error("Missing reply input or completed reset");
}

export function delivery(harness: Harness, send: ReturnType<typeof outgoing>["send"]) {
  const reply = defineTask<Reply, State, null>({
    name: "higgs.reply",
    version: 2,
    initial: () => ({ phase: "settle" }),
    migrate(input, checkpoint) {
      // Detached v1 tasks had no outbox position. Keep all other waits and chunk offsets.
      const { submission, detached } = input as Reply & { detached?: boolean };
      return { input: { submission }, checkpoint: detached ? { phase: "settle" } : checkpoint as State };
    },
    phases: {
      // Admission precedes task creation, so this task can't be the notification target.
      // Wait on the generation observed with the submission, including across tool rounds.
      settle: (task, runtime, context) => runtime.commit(async tx => {
        const input = await replySource(tx, task.input.submission);
        if (input.status === "queued" || input.status === "placed") {
          const { run } = await tx.doc(LiveDoc, input.conversationId);
          if (!run) throw new Error(`No active run for pending input ${input.id}`);
          return { status: "waiting", on: [run.taskId], policy: "allSettled", checkpoint: task.state.checkpoint };
        }
        const outbox = await tx.doc(Outbox);
        // /new confirms once. Keep answers that finished before the abort and report unrelated failures.
        if (outbox.interrupted?.[input.id]) {
          delete outbox.interrupted[input.id];
          if (input.reason === "aborted") return completed;
        }
        if (input.status === "unanswered") {
          log("error", "Input unanswered", { submission: input.id, reason: input.reason });
        }
        // Only settled replies take a place in Telegram's send order.
        const after = outbox.tail;
        outbox.tail = task.id;
        return after === undefined ? { status: "running", checkpoint: firstChunk }
          : { status: "waiting", on: [after], policy: "allSettled", checkpoint: firstChunk };
      }, context),
      // Existing sessions may already have assigned an outbox predecessor at creation.
      wait: (task, runtime, context) => runtime.commit(() => ({
        status: "waiting", on: [task.state.checkpoint.after], policy: "allSettled",
        checkpoint: firstChunk,
      }), context),
      async send(task, runtime, context) {
        const result = await harness.commit(tx => replySource(tx, task.input.submission), context);
        if (result.status === "queued" || result.status === "placed") {
          // Older versions queued some replies before settlement. Release their old
          // position and let a normal reply wait without blocking ready messages.
          return runtime.commit(async tx => {
            await tx.createTask(reply, { submission: result.id }, background);
            return completed;
          }, context);
        }
        let text: string;
        if (result.status === "unanswered") {
          text = "I couldn't complete that request. Reason: " + result.reason;
        } else if (result.type === "write") {
          text = "Started a new conversation.";
        } else {
          const entry = await harness.commit(tx => tx.entry(AssistantEntry, result.answer), context);
          const messages = entry?.model;
          const answer = messages?.[0];
          // A settled input points to one final assistant message. contentText alone
          // would silently skip unknown blocks or coerce malformed text.
          if (!Array.isArray(messages) || messages.length !== 1 || answer?.role !== "assistant" ||
              !["stop", "length", "toolUse"].includes(answer.stopReason) ||
              !Array.isArray(answer.content) || !answer.content.every(block =>
                block?.type === "thinking" || block?.type === "toolCall" ||
                (block?.type === "text" && typeof block.text === "string"))) {
            throw new Error(`Missing or invalid assistant entry ${result.answer}`);
          }
          if (answer.stopReason === "length") {
            text = "The model hit its output limit. The request may be incomplete; check any actions before retrying.";
          } else {
            const content = contentText(answer.content);
            text = content.trim() ? content : "The model returned no final text.";
          }
        }

        // Cap rich messages at 32,768 UTF-16 code units without splitting a surrogate pair.
        const state = task.state.checkpoint;
        let offset = Math.min(state.offset + 32_768, text.length);
        if (offset < text.length && /[\uD800-\uDBFF]/.test(text[offset - 1])) offset--;
        const chunk = text.slice(state.offset, offset);
        try {
          // Telegram rejects blank messages. Still checkpoint the skipped span.
          if (chunk.trim()) {
            const until = await send(chunk, runtime.signal);
            if (until !== undefined) return runtime.sleepUntil(until, state, context);
          }
        } catch (error) {
          // Only a known transient Telegram failure can safely park this checkpoint.
          if (runtime.signal.aborted || !(error instanceof TelegramFailure) || !error.transient || state.retries >= 5) {
            throw error;
          }
          const delay = error.retryAfter ?? 2 ** state.retries;
          log("warn", "Retrying reply", {
            submission: result.id, retry: state.retries + 1, delaySeconds: delay, error: error.message,
          });
          return runtime.sleepUntil(runtime.now() + delay * 1000, { ...state, retries: state.retries + 1 }, context);
        }
        await runtime.commit(() => offset >= text.length ? completed : {
          status: "running", checkpoint: { phase: "send", offset, retries: 0 },
        }, context);
        if (offset >= text.length) log("info", "Reply sent", { submission: result.id });
      },
    },
    abort: (_, runtime, ctx) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });
  return reply;
}
