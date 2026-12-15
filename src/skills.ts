import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, section, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { getOrThrow, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import { parse } from "yaml";

async function preferences(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Cannot read ${path}`, { cause: error });
  }
}

async function listSkills(env: ExecutionEnv, directory: string, context: Context) {
  const skills: string[] = [];
  for (const entry of getOrThrow(await env.listDir(directory, context))) {
    if (entry.kind !== "directory") continue;
    const path = join(directory, entry.name, "SKILL.md");
    const result = await env.readTextFile(path, context);
    if (!result.ok && result.error.code === "not_found") continue;
    const file = getOrThrow(result);
    try {
      const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(file);
      const metadata = header && parse(header[1], { prettyErrors: false });
      if (typeof metadata?.name !== "string" || typeof metadata.description !== "string") {
        throw new Error("Missing skill metadata");
      }
      skills.push(`${metadata.name}: ${metadata.description} (${path})`);
    } catch (error) {
      // YAML errors don't identify the source file on their own.
      throw new Error(`Invalid skill metadata in ${path}`, { cause: error });
    }
  }
  return skills.sort().join("\n") || undefined;
}

export function personal(home: string, toolHome: string, env: ExecutionEnv) {
  const skills = join(toolHome, "skills");
  return defineExtension({
    name: "higgs.personal",
    sections: [
      section("higgs", ({ conversationId }) => [
        "You are Higgs, a personal assistant. Your final answer is delivered as plain text to your owner on Telegram.",
        "Use system local time by default. Run date -Iseconds in bash to check the current time and UTC offset.",
        env instanceof RemoteExecutionEnv
          ? "Tools run in an Arch Linux container as devel with passwordless sudo. Use pacman for packages."
          : "",
        `Read a matching SKILL.md before using a skill. To add one, write ${skills}/<name>/SKILL.md`,
        "with YAML front matter (name, description) between --- lines and Markdown instructions.",
        `Keep supporting scripts in ${join(toolHome, "scripts")} or alongside the skill. Never expose credentials.`,
        conversationId === ROOT_CONVERSATION_ID
          ? "Use the schedule tool for reminders and scheduled work, not shell timers."
          : "This is a scheduled run. Execute the prompt now; do not schedule it again.",
      ].filter(Boolean).join("\n")),
      section("preferences", () => preferences(join(home, "AGENTS.md"))),
      section("skills", (_, context) => listSkills(env, skills, context)),
    ],
  });
}
