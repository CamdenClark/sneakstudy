import { defineDocFamily } from '@earendil-works/pi-durable';
import type { Message, SkillLevel, TurnInput } from './shared';
import type { Reply } from './tutor-artifacts';
import { normalize } from './tutor-prompts';

export type LessonEvidence = {
  answerId: string; checkId: string; checkKey: string;
  grade: NonNullable<Reply['assessment']>['grade']; quote: string; assisted: boolean;
};

export type LessonState = {
  messages: { [K in keyof Message]: Message[K] }[];
  check: { question: string; id: string } | null;
  assisted: boolean;
  evidence: LessonEvidence[];
  level: SkillLevel;
  started: boolean;
  warmOpener: string | null;
  lastTurn: { id: string; card: Reply['card'] } | null;
};

export const lessonDocument = defineDocFamily<LessonState, LessonState>({
  kind: 'sneakstudy.lesson', version: 1, family: true, scope: 'session',
  initial: seed => seed,
  checkpointWhen: (_state, _ops, info) => info.deltasSinceBase >= 16,
});

export function applyLessonTurn(
  state: LessonState, input: TurnInput, reply: Reply, tutor: Message, learner: Message | undefined, warm: boolean,
): void {
  if (state.lastTurn?.id === input.id) return;
  const { check, assisted } = state;
  const { assessment } = reply;
  if (assessment && learner && check) {
    const checkKey = normalize(check.question);
    if (state.level !== 'Independent') {
      state.level = assessment.grade === 'demonstrated' && !assisted && state.evidence.some(previous =>
        previous.grade === 'demonstrated' && !previous.assisted && previous.checkKey !== checkKey) ? 'Independent' : 'Practiced';
    }
    state.evidence.push({ answerId: learner.id, checkId: check.id, checkKey, ...assessment, assisted });
  }
  if (learner) state.messages.push(learner);
  state.messages.push(tutor);
  state.started = true;
  state.lastTurn = { id: input.id, card: reply.card };
  if (warm) state.warmOpener = tutor.id;
  if (input.kind === 'hint') {
    state.assisted = true;
  } else {
    state.check = reply.question ? { question: reply.question, id: tutor.id } : null;
    if (input.kind === 'start') state.assisted = warm;
    else if (!reply.question || input.kind === 'tell') state.assisted = true;
    else if (check) {
      // A repeat or follow-up after a miss is not independent recall.
      state.assisted = normalize(reply.question) === normalize(check.question) || assessment?.grade !== 'demonstrated';
    }
  }
}
