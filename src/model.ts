import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import type { Api, Model, ProviderStreams, StreamOptions } from '@earendil-works/pi-ai';
import { TUTOR_MODEL_NAME } from './shared';

export const TUTOR_MODEL = {
  provider: 'openrouter',
  id: 'google/gemini-4-neon',
  name: TUTOR_MODEL_NAME,
  api: 'openai-completions',
  baseUrl: 'https://openrouter.ai/api/v1',
  reasoning: true,
  // Neon requires reasoning and starts at low. Pi clamps older minimal requests to low.
  thinkingLevelMap: { off: null, minimal: null, xhigh: 'xhigh' },
  input: ['text'],
  // Keep the active conversation and individual generations small for short lessons.
  contextWindow: 32_768,
  maxTokens: 2400,
  cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 1 / 12 },
  compat: { thinkingFormat: 'openrouter', maxTokensField: 'max_tokens', supportsStore: false },
} satisfies Model<'openai-completions'>;

function requireTutorTool<T extends StreamOptions>(options?: T) {
  return {
    ...options,
    async onPayload(payload: unknown, model: Model<Api>) {
      // Pi's simple stream only accepts auto/none; choose the actual function
      // after Pi has resolved the transcript's tools and serialized the request.
      const request = (await options?.onPayload?.(payload, model) ?? payload) as {
        tools?: { type: string; function: { name: string } }[];
        tool_choice?: { type: 'function'; function: { name: string } };
      };
      const tool = request.tools?.[0];
      if (request.tools?.length === 1 && tool?.type === 'function') {
        request.tool_choice = { type: 'function', function: { name: tool.function.name } };
      }
      return request;
    },
  };
}

export function tutorCompletionsApi(): ProviderStreams {
  const api = openAICompletionsApi();
  return {
    stream: (model, context, options) => api.stream(model, context, requireTutorTool(options)),
    streamSimple: (model, context, options) => api.streamSimple(model, context, requireTutorTool(options)),
  };
}
