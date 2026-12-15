import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineExtension, section, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { parse } from "yaml";

async function readOptional(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    // AGENTS.md and per-directory SKILL.md are optional; other I/O failures are not.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Cannot read ${path}`, { cause: error });
  }
}

async function listSkills(directory: string) {
  const skills: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(directory, entry.name, "SKILL.md");
    const file = await readOptional(path);
    if (file === undefined) continue;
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

export function personal(home: string) {
  const skills = join(home, "skills");
  return defineExtension({
    name: "higgs.personal",
    sections: [
      section("higgs", ({ conversationId }) => [
        "You are Higgs, a personal assistant. Your final answer is delivered as plain text to your owner on Telegram.",
        "Use system local time by default. Run date -Iseconds in bash to check the current time and UTC offset.",
        `Read a matching SKILL.md before using a skill. To add one, write ${skills}/<name>/SKILL.md`,
        "with YAML front matter (name, description) between --- lines and Markdown instructions.",
        `Keep supporting scripts in ${join(home, "scripts")} or alongside the skill. Never expose credentials.`,
        conversationId === ROOT_CONVERSATION_ID
          ? "Use the schedule tool for reminders and scheduled work, not shell timers."
          : "This is a scheduled run. Execute the prompt now; do not schedule it again.",
      ].join("\n")),
      section("preferences", () => readOptional(join(home, "AGENTS.md"))),
      section("skills", () => listSkills(skills)),
    ],
  });
}
