import { join } from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";

export async function loadModel(home: string) {
  const models = await ModelRuntime.create({
    authPath: join(home, "auth.json"),
    modelsPath: join(home, "models.json"),
  });
  // Pi's parse errors can include credential fragments.
  if (models.getError()) throw new Error(`Cannot load Pi configuration. Check auth.json and models.json in ${home}.`);

  const settings = SettingsManager.create(process.cwd(), home, { projectTrusted: false });
  if (settings.drainErrors().length) throw new Error(`Cannot load settings.json in ${home}.`);
  const provider = settings.getDefaultProvider() ?? "openai-codex";
  const modelId = settings.getDefaultModel() ?? "gpt-6.3-astra";
  const selected = models.getAvailableSnapshot().find(model => model.provider === provider && model.id === modelId);
  if (!selected) {
    if (!models.getModel(provider, modelId)) throw new Error(`Unknown model: ${provider}/${modelId}`);
    throw new Error(`Cannot access ${provider}/${modelId}. Check your ${provider} credentials.`);
  }

  const thinkingLevel = settings.getModelThinkingLevel(provider, modelId) ??
    settings.getDefaultThinkingLevel() ?? clampThinkingLevel(selected, "high");
  const levels = getSupportedThinkingLevels(selected);
  if (!levels.includes(thinkingLevel)) throw new Error(`Thinking level for ${modelId} must be one of: ${levels.join(", ")}`);
  return { models, agent: { model: { provider, modelId }, thinkingLevel } };
}
