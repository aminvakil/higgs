import { contentText, type JsonObject } from "@earendil-works/pi-ai";
import { LiveDoc, type ConversationView, type LiveState } from "@earendil-works/pi-durable";
import type { InputRichBlockParagraph, InputRichBlockPreformatted } from "grammy/types";

type Block = InputRichBlockParagraph | InputRichBlockPreformatted;

export function liveState(view: ConversationView): LiveState {
  const live = view.docs[LiveDoc.definition.kind];
  if (!live) throw new Error("Missing root conversation live state");
  return live as LiveState;
}

function tail(text: string, limit: number) {
  return (text.length > limit ? "…" + text.slice(1 - limit) : text).toWellFormed();
}

function tool(name: string, status: string, args?: JsonObject, output?: string): Block[] {
  const blocks: Block[] = [{ type: "paragraph", text: [{ type: "bold", text: name }, ` · ${status}`] }];
  const input = Object.entries(args ?? {}).map(([key, value]) =>
    `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`).join("\n");
  if (input) blocks.push({ type: "pre", text: input.length > 500 ? input.slice(0, 499).toWellFormed() + "…" : input });
  if (output?.trim()) blocks.push({ type: "pre", text: tail(output.trim(), 800) });
  return blocks;
}

export function progress(view: ConversationView): Block[] {
  const { run, tools, nestedTools, generation, compactions } = liveState(view);
  const items: Block[][] = [];
  const args = new Map<string, JsonObject>();
  // Live slots disappear between rounds. The transcript also catches calls that
  // started and finished between two Telegram updates, including after a restart.
  for (const entry of view.entries) {
    if (run?.first === undefined || entry.id < run.first) continue;
    const message = entry.model?.[0];
    if (message?.role === "assistant") {
      if (message.stopReason === "aborted" || message.stopReason === "error") continue;
      for (const block of message.content) {
        if (block.type === "toolCall") args.set(block.id, block.arguments);
        if (block.type === "text" && block.text.trim()) items.push([{ type: "paragraph", text: tail(block.text, 800) }]);
      }
    } else if (message?.role === "toolResult") {
      items.push(tool(message.toolName, message.isError ? "failed" : "done",
        args.get(message.toolCallId), contentText(message.content)));
    }
  }
  for (const slot of tools ?? []) {
    if (slot.entry !== undefined) continue; // already shown with its result
    items.push(tool(slot.name, slot.status === "done" ? "no result" : slot.status, args.get(slot.callId), slot.output));
  }
  for (const slot of nestedTools ?? []) {
    items.push(tool(slot.name, slot.summary?.isError ? "failed" : slot.status, slot.arguments, slot.summary?.error ?? slot.output));
  }

  const partial = generation?.message?.content ?? [];
  const text = contentText(partial);
  const calls = partial.filter(block => block.type === "toolCall");
  if (text.trim()) items.push([{ type: "paragraph", text: tail(text, 3000) }]);
  for (const call of calls) items.push(tool(call.name, "preparing", call.arguments));
  if (!tools?.length && !calls.length && !text.trim()) {
    const status = compactions?.some(c => c.blocking) ? "Compacting context…"
      : generation?.retry ? "Waiting to retry the model request…"
      : generation?.deferred ? "Waiting for the model…" : "Thinking…";
    items.push([{ type: "paragraph", text: status }]);
  }
  return items.slice(-5).flat();
}
