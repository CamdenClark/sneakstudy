export interface Topic {
  id: string;
  name: string;
}

export type SkillLevel = 'Unassessed' | 'Practiced' | 'Independent';

export interface Skill {
  id: string;
  name: string;
  level: SkillLevel;
}

export interface Job {
  id: string;
  status: 'pending' | 'done' | 'failed';
  error?: string;
}

export interface TopicDetail extends Topic {
  skills: Skill[];
  plan: Job | null;
}

export interface Message {
  id: string;
  role: 'learner' | 'tutor';
  text: string;
}

export interface Lesson {
  messages: Message[];
  turn: Job | null;
  saved: { id: string; prompt: string }[];
}

export type TurnInput = { id: string } & (
  | { kind: 'start'; placement: boolean }
  | { kind: 'answer'; text: string }
  | { kind: 'hint' | 'tell' | 'easier' | 'harder' }
);

export interface Home {
  account: string;
  topics: Topic[];
  dueCount: number;
  connected: boolean;
}

export type Rating = 'again' | 'hard' | 'good';

export interface ReviewCard {
  id: string;
  topicId: string;
  topicName: string;
  skillId: string;
  sourceId: string;
  prompt: string;
  answer: string;
  revision: number;
}

export interface RatingInput {
  id: string;
  cardId: string;
  revision: number;
  rating: Rating;
}

export interface SearchHit {
  id: string;
  kind: 'lesson' | 'review';
  topicId: string;
  skillId: string;
  sourceId: string;
  title: string;
  excerpt: string;
}
