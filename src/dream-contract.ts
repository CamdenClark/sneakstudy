import type { Message, TopicDetail, TurnInput } from './shared';

export type DreamParams = { learnerId: string; topicId: string; skillId: string; operationId: string };
export type DreamTurn = { id: string; action: TurnInput['kind']; learner?: Message; tutor: Message };
export type DreamSource = { topic: TopicDetail; skillId: string; turns: DreamTurn[] };
