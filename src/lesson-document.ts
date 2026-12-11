import { defineDocFamily } from '@earendil-works/pi-durable';
import type { Message, SkillLevel } from './shared';
import type { Reply } from './tutor-artifacts';

type LessonEvidence = {
  answerId: string; checkId: string; checkKey: string;
  grade: NonNullable<Reply['assessment']>['grade']; quote: string; assisted: boolean;
};

type LessonState = {
  messages: { [K in keyof Message]: Message[K] }[];
  check: { question: string; id: string } | null;
  assisted: boolean;
  evidence: LessonEvidence[];
  level: SkillLevel;
  started: boolean;
  warmOpener: string | null;
  lastTurn: { id: string; card: Reply['card'] } | null;
};

// Read-only legacy format. Native lesson dialogue lives in the Pi conversation.
export const lessonDocument = defineDocFamily<LessonState, LessonState>({
  kind: 'sneakstudy.lesson', version: 1, family: true, scope: 'session',
  initial: seed => seed,
  checkpointWhen: (_state, _ops, info) => info.deltasSinceBase >= 16,
});
