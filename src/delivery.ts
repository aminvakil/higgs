import { contentText } from "@earendil-works/pi-ai";
import {
  AssistantEntry, defineDoc, defineEntry, defineTask, InboxDoc, LiveDoc, ResetEntry, ROOT_CONVERSATION_ID,
  type Conversation, type ConversationId, type EntryDraft, type EntryId, type Harness, type SubmissionId,
  type SubmissionRecord, type TaskId, type TaskInspection, type Tx,
} from "@earendil-works/pi-durable";
import { log } from "./logging.ts";
import { TelegramFailure, type GroupReply, type outgoing } from "./telegram.ts";

const Outbox = defineDoc<{ tail?: TaskId; interrupted?: Record<string, true> }>({
  kind: "higgs.outbox", scope: "session", version: 1,
  initial: () => ({}), checkpointWhen: () => true,
});
type StopTarget = { conversation: ConversationId; inputs: SubmissionId[] };
const PendingStops = defineDoc<Record<string, StopTarget[]>>({
  kind: "higgs.pending-stops", scope: "conversation", history: "latest", fork: "initial", version: 1,
  initial: () => ({}), checkpointWhen: () => true,
});
const Stop = defineEntry<boolean>("higgs.stop");
export const AgentStatus = defineEntry<string>("higgs.agent-status");
export const UploadError = defineEntry<{ content: string; error: string }>("higgs.upload-error");
export const noReply = "NO_REPLY";
const Reported = defineDoc<{ answers: EntryId[] }>({
  kind: "higgs.reported", scope: "conversation", history: "latest", fork: "initial", version: 1,
  initial: () => ({ answers: [] }), checkpointWhen: () => true,
});
type Reply = { submission: SubmissionId; agent?: string; group?: GroupReply };
type State =
  | { phase: "settle" }
  | { phase: "send"; offset: number; retries: number };
const firstChunk = { phase: "send", offset: 0, retries: 0 } as const;
export const completed = { status: "terminal", outcome: { status: "completed", result: null } } as const;
export const background = { ownership: { kind: "conversation" }, background: true } as const;

export async function canStopDraft(tx: Tx, chat: ConversationId, requestId: string, draftId: number) {
  // The first input identifies the draft across tool rounds. A replay after
  // abort must finish the saved stop even though the run is no longer live.
  const { run } = await tx.doc(LiveDoc, chat);
  return run?.inputs[0] === draftId || (await tx.doc(PendingStops, chat))[requestId] !== undefined;
}

// Only an intentional stop or reset suppresses an aborted reply. Foreground
// subagent submissions notify their tool and have no Telegram reply task.
export async function interruptReplies(
  tx: Tx, conversation: ConversationId, stop?: { chat: ConversationId; requestId: string },
) {
  const { run } = await tx.doc(LiveDoc, conversation);
  const { items } = await tx.doc(InboxDoc, conversation);
  const ids = [...(run?.inputs ?? []), ...items.filter(item => item.mode !== "write").map(item => item.id)];
  if (stop) {
    // An abort and its Telegram admission are separate commits. Keep the original
    // targets even after their reply tasks have consumed the interruption flags.
    const requests = await tx.doc(PendingStops, stop.chat);
    requests[stop.requestId] ??= [];
    const targets = requests[stop.requestId];
    const saved = targets.find(target => target.conversation === conversation);
    // Retrying abort is safe only while all live inputs are original targets.
    if (saved) return ids.every(id => saved.inputs.includes(id)) ? ids : [];
    targets.push({ conversation, inputs: ids });
  }
  if (!ids.length) return ids;
  const outbox = await tx.doc(Outbox);
  outbox.interrupted ??= {};
  for (const id of ids) {
    if (!(await tx.submission(id))?.notify) outbox.interrupted[id] = true;
  }
  return ids;
}

// A request can finish between the snapshot and the abort mark.
export async function wasAborted(tx: Tx, pending: SubmissionId[]) {
  for (const id of pending) {
    const input = await tx.submission(id);
    if (!input) throw new Error(`Missing cancellation target ${id}`);
    if (input.reason === "aborted") return true;
  }
  return false;
}

export async function admitStop(tx: Tx, chat: Conversation, requestId: string) {
  const requests = await tx.doc(PendingStops, chat.id);
  const targets = requests[requestId];
  if (!targets) throw new Error(`Missing cancellation targets for ${requestId}`);
  const stopped: ConversationId[] = [];
  for (const { conversation, inputs } of targets) {
    if (await wasAborted(tx, inputs)) stopped.push(conversation);
  }
  delete requests[requestId];
  // Admission must precede other table writes. Commit all markers with the command.
  const entry = stopEntry(stopped.length > 0);
  const submission = await chat.admit(tx, { type: "write", requestId, entry });
  for (const id of stopped) if (id !== chat.id) await tx.appendEntry(id, entry);
  return submission;
}

function stopEntry(cancelled: boolean): EntryDraft {
  if (!cancelled) return { kind: Stop.kind, data: false };
  // Aborted assistant messages are omitted from context, but the original request remains.
  const content = "[/stop: The owner cancelled pending work in this chat. Do not resume it unless asked.]";
  return { kind: Stop.kind, data: true, model: [{ role: "user", content, timestamp: Date.now() }] };
}

export async function pendingRun(tx: Tx, input: SubmissionRecord) {
  const { run } = await tx.doc(LiveDoc, input.conversationId);
  if (!run) throw new Error(`No active run for pending input ${input.id}`);
  return run.taskId;
}

async function replySource(tx: Tx, id: SubmissionId) {
  const result = await tx.submission(id);
  if (result?.type === "input") return result;
  if (result?.type === "write" && result.status === "done") {
    const entry = await tx.entry(result.entry);
    if (ResetEntry.is(entry)) return { ...result, text: "Started a new conversation.", isError: false };
    if (Stop.is(entry)) return { ...result, text: entry.data ? "Stopped." : "Nothing to stop.", isError: false };
    if (AgentStatus.is(entry)) return { ...result, text: entry.data, isError: false };
    if (UploadError.is(entry)) return { ...result, text: entry.data.error, isError: true };
  }
  throw new Error("Missing reply input or completed command");
}

export async function answerText(tx: Tx, id: EntryId) {
  const entry = await tx.entry(AssistantEntry, id);
  const messages = entry?.model;
  const answer = messages?.[0];
  // A settled input points to one final assistant message. contentText alone
  // would silently skip unknown blocks or coerce malformed text.
  if (!Array.isArray(messages) || messages.length !== 1 || answer?.role !== "assistant" ||
      !["stop", "length", "toolUse"].includes(answer.stopReason) ||
      !Array.isArray(answer.content) || !answer.content.every(block =>
        block?.type === "thinking" || block?.type === "toolCall" ||
        (block?.type === "text" && typeof block.text === "string"))) {
    throw new Error(`Missing or invalid assistant entry ${id}`);
  }
  if (answer.stopReason === "length") {
    return { text: "The model hit its output limit. The request may be incomplete; check any actions before retrying.", isError: true };
  }
  const text = contentText(answer.content);
  return text.trim() ? { text, isError: false } : { text: "The model returned no final text.", isError: true };
}

// A group reply waiting on generation already carries its chat and topic, even after restart.
export function watchGroupTyping(
  harness: Harness, tasks: readonly TaskInspection[], start: ReturnType<typeof outgoing>["startTyping"],
) {
  const active = new Map<TaskId, () => void>();
  function update(record: TaskInspection["record"]) {
    if (record.kind !== "higgs.reply") return;
    const { group } = record.input as Reply;
    if (!group?.addressed) return;
    const { id, state } = record;
    if (record.abortRequested || (state.checkpoint as State | undefined)?.phase !== "settle") {
      active.get(id)?.();
      active.delete(id);
    } else if (state.status === "waiting" && !active.has(id)) {
      active.set(id, start(group));
    }
  }
  for (const { record } of tasks) update(record);
  harness.observeCommits({
    advance({ changes }) {
      for (const change of changes) if (change.type === "task") update(change.value);
    },
    end() {
      for (const stop of active.values()) stop();
    },
  });
}

export function delivery(harness: Harness, send: ReturnType<typeof outgoing>["send"]) {
  return defineTask<Reply, State, null>({
    name: "higgs.reply",
    version: 2,
    initial: () => ({ phase: "settle" }),
    phases: {
      // Admission precedes task creation, so this task can't be the notification target.
      // Wait on the generation observed with the submission, including across tool rounds.
      settle: (task, runtime, context) => runtime.commit(async tx => {
        const input = await replySource(tx, task.input.submission);
        if (input.status === "queued" || input.status === "placed") {
          return {
            status: "waiting", on: [await pendingRun(tx, input)], policy: "allSettled", checkpoint: task.state.checkpoint,
          };
        }
        const outbox = await tx.doc(Outbox);
        // Keep answers that finished before the abort and report unrelated failures.
        if (outbox.interrupted?.[input.id]) {
          delete outbox.interrupted[input.id];
          if (input.reason === "aborted") return completed;
        }
        // A steer and the original input can settle with the same final answer.
        if (input.type === "input" && (input.conversationId === ROOT_CONVERSATION_ID || task.input.agent)) {
          if (input.status === "done") {
            const reported = await tx.doc(Reported, input.conversationId);
            if (reported.answers.includes(input.answer)) return completed;
            reported.answers.push(input.answer);
          } else {
            // Only the first input reports a shared failure. Identical reasons alone
            // don't identify a run, especially after a queued follow-up starts.
            const { runFailure } = await tx.doc(LiveDoc, input.conversationId);
            if (runFailure && runFailure.inputs.indexOf(input.id) > 0) return completed;
          }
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
      async send(task, runtime, context) {
        const result = await harness.commit(tx => replySource(tx, task.input.submission), context);
        if (result.status === "queued" || result.status === "placed") {
          throw new Error(`Cannot send a reply for pending input ${result.id}`);
        }
        let group = task.input.group;
        let text: string;
        let isError = false;
        if (result.status === "unanswered") {
          text = "I couldn't complete that request. Reason: " + result.reason;
          isError = true;
        } else if (result.type === "write") {
          ({ text, isError } = result);
        } else {
          ({ text, isError } = await harness.commit(tx => answerText(tx, result.answer), context));
          if (group && text.trim() === noReply) return runtime.commit(() => completed, context);
        }
        if (isError && group && !group.addressed) {
          text = `Group ${group.chatId}, message ${group.messageId}:\n\n${text}`;
          group = undefined;
        }
        if (task.input.agent) text = `${task.input.agent}:\n\n${text}`;

        // Cap rich messages at 32,768 UTF-16 code units without splitting a surrogate pair.
        const state = task.state.checkpoint;
        let offset = Math.min(state.offset + 32_768, text.length);
        if (offset < text.length && /[\uD800-\uDBFF]/.test(text[offset - 1])) offset--;
        const chunk = text.slice(state.offset, offset);
        try {
          // Telegram rejects blank messages. Still checkpoint the skipped span.
          if (chunk.trim()) {
            const until = await send(chunk, runtime.signal, group);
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
}
