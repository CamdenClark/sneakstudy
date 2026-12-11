import type { Model } from '@earendil-works/pi-ai';

export const TUTOR_MODEL = {
  provider: 'openrouter',
  id: 'google/gemini-4-neon',
  name: 'Gemini 4 Neon',
  api: 'openai-completions',
  baseUrl: 'https://openrouter.ai/api/v1',
  reasoning: true,
  input: ['text'],
  // Keep the active conversation and individual generations small for short lessons.
  contextWindow: 32_768,
  maxTokens: 2400,
  cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 1 / 12 },
  compat: { thinkingFormat: 'openrouter' },
} satisfies Model<'openai-completions'>;
