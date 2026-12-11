export const TUTOR_MODEL_NAME = 'Gemini 4 Neon';

export interface Topic {
  id: string;
  name: string;
}

export type SkillLevel = 'Unassessed' | 'Practiced' | 'Independent';
export type DiagnosticStatus = 'unprepared' | 'preparing' | 'ready' | 'passed' | 'needs-lesson' | 'failed';

export interface Skill {
  id: string;
  name: string;
  level: SkillLevel;
  diagnostic: DiagnosticStatus;
  started: boolean;
  nextFocus?: string;
}

export interface Job {
  id: string;
  status: 'pending' | 'done' | 'failed';
  error?: string;
}

export interface TopicDetail extends Topic {
  skills: Skill[];
  plan: Job | null;
  nextFocus?: string;
}

export interface Message {
  id: string;
  role: 'learner' | 'tutor';
  text: string;
}

export type DiagnosticProgress =
  | { status: 'active'; number: number; total: number; question: { id: string; text: string; options: string[] } }
  | { status: 'complete'; correct: number; total: number; passed: boolean };

export interface Diagnostic {
  generation: Job | null;
  progress: DiagnosticProgress | null;
}

export type DiagnosticInput = { id: string } & (
  | { kind: 'prepare' }
  | { kind: 'choice'; questionId: string; option: number }
);

export interface Lesson {
  messages: Message[];
  turn: Job | null;
  saved: { id: string; prompt: string }[];
  started: boolean;
  preparation: Job | null;
}

export type TurnInput = { id: string } & (
  | { kind: 'start' }
  | { kind: 'answer'; text: string }
  | { kind: 'hint' | 'tell' }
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
