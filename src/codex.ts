import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createModels, InMemoryCredentialStore, type Credential } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";

export async function codex(home: string) {
  const file = join(home, "auth.json");
  const provider = openaiCodexProvider();
  const json = await readFile(file, "utf8");
  let auth: Record<string, Credential>;
  try {
    auth = JSON.parse(json);
  } catch (error) {
    // JSON.parse can include token fragments in SyntaxError messages.
    if (!(error instanceof SyntaxError)) throw error;
    throw new SyntaxError(`Invalid JSON in ${file}`);
  }
  const credential = auth?.[provider.id];
  if (credential?.type !== "oauth" ||
      typeof credential.access !== "string" || !credential.access.trim() ||
      typeof credential.refresh !== "string" || !credential.refresh.trim() ||
      !Number.isFinite(credential.expires)) {
    throw new Error(`Invalid Codex OAuth record in ${file}. Run pi-ai login openai-codex.`);
  }

  // Use pi-ai's per-provider serialization for refresh. Only one Higgs process owns this file.
  class Credentials extends InMemoryCredentialStore {
    async load() {
      await super.modify(provider.id, async () => credential);
    }

    override modify(...[id, update, options]: Parameters<InMemoryCredentialStore["modify"]>) {
      return super.modify(id, async current => {
        const next = await update(current);
        if (next) {
          await writeFile(file + ".tmp", JSON.stringify({ ...auth, [id]: next }), { mode: 0o600 });
          await rename(file + ".tmp", file);
        }
        return next;
      }, options);
    }
  }

  const credentials = new Credentials();
  await credentials.load();
  const models = createModels({ credentials });
  models.setProvider(provider);
  return models;
}
