import type { ProviderId } from './types.ts';

export interface ModelEntry {
  provider: ProviderId;
  model: string;
  tier: 'fast' | 'strong';
  tools: boolean;
  structured: boolean;
  contextTokens: number;
}

// Replace these synthetic names with real models; adding a model is adding one entry.
export const exampleCatalog: ModelEntry[] = [
  { provider: 'openai', model: 'example-fast', tier: 'fast', tools: true, structured: true, contextTokens: 8_000 },
  { provider: 'openai', model: 'example-strong', tier: 'strong', tools: true, structured: true, contextTokens: 32_000 },
  { provider: 'anthropic', model: 'example-fast', tier: 'fast', tools: true, structured: true, contextTokens: 8_000 },
  { provider: 'anthropic', model: 'example-strong', tier: 'strong', tools: true, structured: true, contextTokens: 32_000 },
  { provider: 'gemini', model: 'example-fast', tier: 'fast', tools: true, structured: true, contextTokens: 8_000 },
  { provider: 'gemini', model: 'example-strong', tier: 'strong', tools: true, structured: true, contextTokens: 32_000 },
];

export interface ModelNeeds {
  tier: ModelEntry['tier'];
  tools: boolean;
  structured: boolean;
  inputTokens: number;
}

export function chooseModels(needs: ModelNeeds, catalog: readonly ModelEntry[]): ModelEntry[] {
  return catalog
    .filter((entry) => (!needs.tools || entry.tools)
      && (!needs.structured || entry.structured)
      && entry.contextTokens >= needs.inputTokens)
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => Number(b.entry.tier === needs.tier) - Number(a.entry.tier === needs.tier) || a.index - b.index)
    .map(({ entry }) => entry);
}
