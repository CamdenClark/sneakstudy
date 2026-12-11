import { defineEntry, type EntryRecord } from '@earendil-works/pi-durable';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { TUTOR_MODEL } from './model';
import type { Message, TurnInput } from './shared';

export const lessonInput = defineEntry<{ operationId: string; action: TurnInput['kind'] }>('sneakstudy.lesson-input');
export const warmOpening = defineEntry<{ operationId: string }>('sneakstudy.warm-opening');
export const recoveredTurn = defineEntry<{ operationId: string }>('sneakstudy.recovered-turn');
export const legacyMessage = defineEntry<{ id: string }>('sneakstudy.legacy-message');

export function authoredTutor(text: string): AssistantMessage {
  return {
    role: 'assistant', content: [{ type: 'text', text }], timestamp: Date.now(), stopReason: 'stop',
    api: TUTOR_MODEL.api, provider: TUTOR_MODEL.provider, model: TUTOR_MODEL.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}

export function authoredLearner(text: string) {
  return { role: 'user' as const, content: text, timestamp: Date.now() };
}

export function textBlocks(content: readonly { type: string; text?: string }[]): string {
  let text = '';
  for (const block of content) if (block.type === 'text' && block.text) text += block.text;
  return text;
}

export function transcriptText(entry: EntryRecord | undefined, role: Message['role']): string {
  for (const message of entry?.model ?? []) {
    if (role === 'tutor' && message.role === 'assistant') return textBlocks(message.content);
    if (role === 'learner' && message.role === 'user') {
      return typeof message.content === 'string' ? message.content : textBlocks(message.content);
    }
  }
  return '';
}
