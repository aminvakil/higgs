import { defineExtension, GenerationTask, hook, ToolTask } from "@earendil-works/pi-durable";

const levels = ["error", "warn", "info", "debug"] as const;
const configured = process.env.LOG_LEVEL ?? "info";
const threshold = levels.findIndex(level => level === configured);
if (threshold < 0) throw new Error(`LOG_LEVEL must be one of: ${levels.join(", ")}`);

type Level = typeof levels[number];
type Fields = Record<string, string | number | boolean | undefined>;

export function log(level: Level, message: string, fields: Fields = {}) {
  if (levels.indexOf(level) > threshold) return;
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) message += ` ${key}=${JSON.stringify(value)}`;
  }
  console[level](level.toUpperCase().padEnd(5), message);
}

// Select metadata explicitly: even diagnostics can contain prompts, commands or tool output.
export const logging = defineExtension({
  name: "higgs.logging",
  hooks: [
    hook(GenerationTask, {
      beforeRequest({ messages }, { conversationId }) {
        log("debug", "Model request", { conversation: conversationId, messages: messages.length });
        return undefined;
      },
      afterResponse({ model, stopReason, usage, durationMs }, { conversationId }) {
        const warn = stopReason === "error" || stopReason === "aborted" || stopReason === "length";
        log(warn ? "warn" : "debug", "Model response", {
          conversation: conversationId, model, stop: stopReason,
          input: usage.input, output: usage.output, cacheRead: usage.cacheRead, durationMs,
        });
      },
    }),
    hook(ToolTask, {
      beforeTool({ name, id }, { conversationId }) {
        log("debug", "Tool called", { conversation: conversationId, name, id });
        return undefined;
      },
      afterTool({ name, id }, result, { conversationId }) {
        log(result.isError ? "warn" : "debug", "Tool finished", {
          conversation: conversationId, name, id, error: result.isError ?? false,
          code: result.diagnostics?.find(d => d.severity === "error")?.code,
        });
        return undefined;
      },
    }),
  ],
});
