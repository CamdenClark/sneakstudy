import type { DurableObject } from 'cloudflare:workers';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, type ConversationId, type Storage } from '@earendil-works/pi-durable';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle, LifecycleCapability, type LifecycleJobContext } from 'agents/lifecycle';
import type { Job, Lesson, Message, Skill, SkillLevel, Topic, TopicDetail, TurnInput } from './shared';
import {
  LESSON_INSTRUCTIONS, PLANNING_INSTRUCTIONS, lessonPrompt, normalize, parsePlan, parseReply, type Reply,
} from './tutor-prompts';

// The OpenRouter and Pi 1.9 catalogs list this model on the Chat Completions API.
// Sneakstudy uses only text and caps generation and the active context for these short lessons.
const MODEL: Model<'openai-completions'> = {
  provider: 'openrouter', id: 'openai/gpt-4.1-mini', name: 'GPT-4.1 Mini',
  api: 'openai-completions', baseUrl: 'https://openrouter.ai/api/v1',
  reasoning: false, input: ['text'], contextWindow: 32_768, maxTokens: 1400,
  cost: { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 },
};
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const JOB_PREFIX = 'sneakstudy-tutor:';
const PROVIDER_FAILURE = 'The tutor couldn’t finish. Check your OpenRouter credits or reconnect in Settings, then try again.';
const RESPONSE_FAILURE = 'The tutor’s reply wasn’t usable. Please try again.';
const JOB_FAILURE = 'The tutor couldn’t finish. Please try again.';

type SavedCard = Lesson['saved'][number];

export interface TutorHooks {
  getKey(): Promise<string | undefined>;
  saveCard(input: { topicId: string; topicName: string; skillId: string; sourceId: string; prompt: string; answer: string }): SavedCard;
  indexLesson(input: { topicId: string; skillId: string; sourceId: string; title: string; text: string }): void;
}

export class TutorError extends Error {
  constructor(readonly status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = 'TutorError';
  }
}

// SQLite's cursor type requires an implicit index signature, which interfaces do not have.
type Row<T> = { [K in keyof T]: T[K] };
type TopicRow = Row<Topic> & { session: string | null };
type SkillRow = Row<Skill> & {
  session: string | null;
  question: string | null;
  question_id: string | null;
  assisted: number;
  placement_left: number;
};
type Operation = {
  id: string;
  topic_id: string;
  skill_id: string | null;
  input: string | null;
  status: Job['status'];
  error: string | null;
};

function job(operation: Operation | undefined): Job | null {
  if (!operation) return null;
  const { id, status, error } = operation;
  return error ? { id, status, error } : { id, status };
}

function textInput(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new TutorError(400, `${label} is invalid.`);
  const text = value.trim();
  if (!text || text.length > max) throw new TutorError(400, `${label} must be 1–${max} characters.`);
  return text;
}

function operationId(id: unknown): string {
  if (typeof id !== 'string' || !UUID.test(id)) throw new TutorError(400, 'A valid operation ID is required.');
  return id.toLowerCase();
}

function cleanTurn(input: TurnInput): TurnInput {
  const id = operationId(input?.id);
  switch (input.kind) {
    case 'start':
      if (typeof input.placement !== 'boolean') throw new TutorError(400, 'Choose whether to use placement.');
      return { id, kind: 'start', placement: input.placement };
    case 'answer':
      return { id, kind: 'answer', text: textInput(input.text, 'Answer', 4000) };
    case 'hint':
    case 'tell':
    case 'easier':
    case 'harder':
      return { id, kind: input.kind };
    default:
      throw new TutorError(400, 'Unrecognized lesson action.');
  }
}

function learnerMessage(input: TurnInput): Message | undefined {
  return input.kind === 'answer' ? { id: `${input.id}:learner`, role: 'learner', text: input.text } : undefined;
}

class TutorJobs extends LifecycleCapability {
  constructor(
    private readonly advance: (id: string) => Promise<boolean>,
    private readonly fail: (id: string, message: string) => void,
  ) {
    super('sneakstudy-tutor');
  }

  async ensure(id: string): Promise<void> {
    const key = JOB_PREFIX + id;
    if (!this.lifecycle.jobs.get(key)) {
      await this.lifecycle.jobs.push({ id: key, fn: 'advance', time: Date.now(), singleflight: true, recoveryLoop: true });
    }
  }

  async onJob({ job }: LifecycleJobContext) {
    if (!await this.advance(job.id.slice(JOB_PREFIX.length))) return { rescheduleAt: Date.now() + 1500 };
  }

  onJobError({ job }: LifecycleJobContext): void {
    this.fail(job.id.slice(JOB_PREFIX.length), JOB_FAILURE);
  }
}

export class Tutor<Env extends object = object> {
  private readonly pi: PiHarness;
  private readonly lifecycle: Lifecycle<Env>;
  private readonly jobs: TutorJobs;
  private piStore!: Storage;

  constructor(host: DurableObject<Env>, private readonly storage: DurableObjectStorage, private readonly hooks: TutorHooks) {
    storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS tutor_topics (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        session TEXT
      );
      CREATE TABLE IF NOT EXISTS tutor_skills (
        id TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL REFERENCES tutor_topics(id),
        name TEXT NOT NULL,
        position INTEGER NOT NULL,
        level TEXT NOT NULL DEFAULT 'Unassessed',
        session TEXT,
        question TEXT,
        question_id TEXT,
        assisted INTEGER NOT NULL DEFAULT 0,
        placement_left INTEGER NOT NULL DEFAULT 0,
        UNIQUE (topic_id, position)
      );
      CREATE TABLE IF NOT EXISTS tutor_operations (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        topic_id TEXT NOT NULL REFERENCES tutor_topics(id),
        skill_id TEXT REFERENCES tutor_skills(id),
        input TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS tutor_operations_scope ON tutor_operations(topic_id, skill_id, seq DESC);
      CREATE TABLE IF NOT EXISTS tutor_messages (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        skill_id TEXT NOT NULL REFERENCES tutor_skills(id),
        role TEXT NOT NULL,
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tutor_messages_skill ON tutor_messages(skill_id, seq);
      CREATE TABLE IF NOT EXISTS tutor_saved (
        seq INTEGER PRIMARY KEY,
        skill_id TEXT NOT NULL REFERENCES tutor_skills(id),
        id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        UNIQUE (skill_id, id)
      );
      CREATE INDEX IF NOT EXISTS tutor_saved_skill ON tutor_saved(skill_id, seq);
      CREATE TABLE IF NOT EXISTS tutor_evidence (
        answer_id TEXT PRIMARY KEY REFERENCES tutor_messages(id),
        skill_id TEXT NOT NULL REFERENCES tutor_skills(id),
        check_id TEXT NOT NULL REFERENCES tutor_messages(id),
        check_key TEXT NOT NULL,
        grade TEXT NOT NULL,
        quote TEXT NOT NULL,
        assisted INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tutor_evidence_independent ON tutor_evidence(skill_id, check_key)
        WHERE grade = 'demonstrated' AND assisted = 0;
    `);

    this.pi = new PiHarness({
      defaults: { model: MODEL },
      harness: async ({ storage: piStore, context, instrument }) => {
        const models = createModels();
        models.setProvider(createProvider({
          id: MODEL.provider,
          baseUrl: MODEL.baseUrl,
          models: [MODEL],
          api: openAICompletionsApi(),
          auth: { apiKey: {
            name: 'OpenRouter API key',
            resolve: async () => {
              const key = await this.hooks.getKey();
              return key ? { auth: { apiKey: key }, source: 'Sneakstudy' } : undefined;
            },
          } },
        }));
        const pi = await Harness.open(piStore, instrument({
          models,
          registry: createRegistry(),
          settings: {
            retry: { maxRetries: 1 },
            stream: { timeoutMs: 20_000, maxRetries: 0, cacheRetention: 'none' },
            compaction: { reserveTokens: 2500, keepRecentTokens: 10_000 },
          },
        }), context);
        this.piStore = piStore;
        return pi;
      },
    });
    this.jobs = new TutorJobs(id => this.advance(id), (id, message) => this.fail(id, message));
    this.lifecycle = Lifecycle.install(host).use(this.pi).use(this.jobs);
  }

  listTopics(): Topic[] {
    return this.storage.sql.exec<Row<Topic>>('SELECT id, name FROM tutor_topics ORDER BY rowid DESC').toArray();
  }

  createTopic(name: string): Topic {
    const topic = { id: crypto.randomUUID(), name: textInput(name, 'Topic name', 120) };
    this.storage.sql.exec('INSERT INTO tutor_topics (id, name) VALUES (?, ?)', topic.id, topic.name);
    return topic;
  }

  async getTopic(topicId: string): Promise<TopicDetail> {
    const topic = this.topic(topicId);
    await this.recover(this.latest(topicId, null));
    return this.topicDetail(topic);
  }

  async plan(topicId: string, id: string): Promise<TopicDetail> {
    const topic = this.topic(topicId);
    await this.admit({ id: operationId(id), topic_id: topicId, skill_id: null, input: null });
    return this.topicDetail(topic);
  }

  async getLesson(topicId: string, skillId: string): Promise<Lesson> {
    this.skill(topicId, skillId);
    await this.recover(this.latest(topicId, skillId));
    return this.lesson(topicId, skillId);
  }

  async turn(topicId: string, skillId: string, input: TurnInput): Promise<Lesson> {
    this.skill(topicId, skillId);
    const turn = cleanTurn(input);
    await this.admit({ id: turn.id, topic_id: topicId, skill_id: skillId, input: JSON.stringify(turn) });
    return this.lesson(topicId, skillId);
  }

  private async admit(operation: Omit<Operation, 'status' | 'error'>): Promise<void> {
    const prior = this.admission(operation);
    if (prior) return this.recover(prior);
    const key = await this.hooks.getKey();
    if (key) await this.lifecycle.start();
    // Another request may have been admitted while checking the key or starting Lifecycle.
    const afterStartup = this.admission(operation);
    if (afterStartup) return this.recover(afterStartup);
    if (!key) throw new TutorError(400, 'Connect OpenRouter to start planning or tutoring.');
    this.storage.sql.exec(`INSERT INTO tutor_operations (id, topic_id, skill_id, input) VALUES (?, ?, ?, ?)`,
      operation.id, operation.topic_id, operation.skill_id, operation.input);
    // Queue the alarm before returning; GET also restores a missing queue entry from the persisted operation.
    await this.jobs.ensure(operation.id);
  }

  private admission(operation: Omit<Operation, 'status' | 'error'>): Operation | undefined {
    const { id, topic_id, skill_id, input } = operation;
    const prior = this.operation(id);
    if (prior) {
      if (prior.topic_id !== topic_id || prior.skill_id !== skill_id || prior.input !== input) {
        throw new TutorError(409, 'This operation ID was already used for a different request.');
      }
      return prior;
    }
    const latest = this.latest(topic_id, skill_id);
    if (latest?.status === 'pending') throw new TutorError(409, 'There is already a request in progress.');
    if (skill_id === null) {
      if (latest?.status === 'done') throw new TutorError(409, 'This topic already has a skill map.');
    } else {
      const turn: TurnInput = JSON.parse(input!);
      const started = this.storage.sql.exec('SELECT 1 FROM tutor_messages WHERE skill_id = ? LIMIT 1', skill_id).toArray().length > 0;
      if (turn.kind === 'start' ? started : !started) {
        throw new TutorError(409, started ? 'This lesson has already started.' : 'Start the lesson first.');
      }
    }
  }

  private topic(id: string): TopicRow {
    const [topic] = this.storage.sql.exec<TopicRow>('SELECT id, name, session FROM tutor_topics WHERE id = ?', id).toArray();
    if (!topic) throw new TutorError(404, 'Topic not found.');
    return topic;
  }

  private skill(topicId: string, skillId: string): SkillRow {
    const [skill] = this.storage.sql.exec<SkillRow>('SELECT id, name, level, session, question, question_id, assisted, placement_left FROM tutor_skills WHERE topic_id = ? AND id = ?', topicId, skillId).toArray();
    if (!skill) throw new TutorError(404, 'Skill not found.');
    return skill;
  }

  private operation(id: string): Operation | undefined {
    return this.storage.sql.exec<Operation>('SELECT id, topic_id, skill_id, input, status, error FROM tutor_operations WHERE id = ?', id).toArray()[0];
  }

  private latest(topicId: string, skillId: string | null): Operation | undefined {
    return this.storage.sql.exec<Operation>(`SELECT id, topic_id, skill_id, input, status, error FROM tutor_operations
      WHERE topic_id = ? AND skill_id IS ? ORDER BY seq DESC LIMIT 1`, topicId, skillId).toArray()[0];
  }

  private topicDetail({ id, name }: Topic): TopicDetail {
    const skills = this.storage.sql.exec<Row<Skill>>('SELECT id, name, level FROM tutor_skills WHERE topic_id = ? ORDER BY position', id).toArray();
    return { id, name, skills, plan: job(this.latest(id, null)) };
  }

  private lesson(topicId: string, skillId: string): Lesson {
    const turn = this.latest(topicId, skillId);
    const messages = this.storage.sql.exec<Row<Message>>('SELECT id, role, text FROM tutor_messages WHERE skill_id = ? ORDER BY seq', skillId).toArray();
    // Project only the latest uncommitted answer, so retrying a failed turn adds no duplicate.
    if (turn?.input && turn.status !== 'done') {
      const learner = learnerMessage(JSON.parse(turn.input));
      if (learner) messages.push(learner);
    }
    const saved = this.storage.sql.exec<SavedCard>('SELECT id, prompt FROM tutor_saved WHERE skill_id = ? ORDER BY seq', skillId).toArray();
    return { messages, turn: job(turn), saved };
  }

  private async recover(operation: Operation | undefined): Promise<void> {
    if (operation?.status === 'pending') {
      await this.lifecycle.start();
      if (this.operation(operation.id)?.status === 'pending') await this.jobs.ensure(operation.id);
    }
  }

  private async advance(id: string): Promise<boolean> {
    const operation = this.operation(id);
    if (operation?.status !== 'pending') return true;
    const topic = this.topic(operation.topic_id);
    const skill = operation.skill_id === null ? null : this.skill(topic.id, operation.skill_id);
    const input: TurnInput | null = operation.input === null ? null : JSON.parse(operation.input);
    const scope = skill ?? topic;
    let sessionId = scope.session;
    if (sessionId === null) {
      const session = await this.pi.sessions.create({ agent: { instructions: skill ? LESSON_INSTRUCTIONS : PLANNING_INSTRUCTIONS } });
      sessionId = session.id;
      if (skill) this.storage.sql.exec('UPDATE tutor_skills SET session = ? WHERE id = ?', sessionId, skill.id);
      else this.storage.sql.exec('UPDATE tutor_topics SET session = ? WHERE id = ?', sessionId, topic.id);
    } else {
      // Let Pi reopen after a storage fault before reading the current store.
      await this.pi.pi();
    }
    const session = this.pi.session(sessionId);
    const submission = await this.piStore.submissionByRequest(Number(sessionId) as ConversationId, id, BACKGROUND_CONTEXT);
    if (!submission) {
      const prompt = skill && input
        ? lessonPrompt(topic.name, skill.name, input, skill.question, input.kind === 'start' && input.placement ? 3 : skill.placement_left)
        : JSON.stringify({ topic: topic.name });
      await session.submit(prompt, { operationId: id, entry: { kind: 'sneakstudy.input' } });
      return false;
    }
    if (submission.status === 'queued' || submission.status === 'placed') return false;
    const result = await session.wait(id);
    if (result.status === 'unanswered') {
      this.fail(id, result.reason === 'model_error' || result.reason === 'no_model' ? PROVIDER_FAILURE : JOB_FAILURE);
    } else if (skill && input) {
      const reply = parseReply(result.text ?? '', input, skill.question);
      if (reply) this.finishTurn(topic, skill, input, reply);
      else this.fail(id, RESPONSE_FAILURE);
    } else {
      const skills = parsePlan(result.text ?? '');
      if (skills) this.finishPlan(topic.id, id, skills);
      else this.fail(id, RESPONSE_FAILURE);
    }
    return true;
  }

  private fail(id: string, error: string): void {
    this.storage.sql.exec("UPDATE tutor_operations SET status = 'failed', error = ? WHERE id = ? AND status = 'pending'", error, id);
  }

  private finishPlan(topicId: string, operationId: string, skills: string[]): void {
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      skills.forEach((name, position) => {
        sql.exec('INSERT INTO tutor_skills (id, topic_id, name, position) VALUES (?, ?, ?, ?)', crypto.randomUUID(), topicId, name, position);
      });
      sql.exec("UPDATE tutor_operations SET status = 'done' WHERE id = ?", operationId);
    });
  }

  private finishTurn(topic: Topic, skill: SkillRow, input: TurnInput, reply: Reply): void {
    const sql = this.storage.sql;
    const tutorText = reply.text && reply.question ? `${reply.text}\n\n${reply.question}` : reply.question ?? reply.text;
    const tutor: Message = { id: `${input.id}:tutor`, role: 'tutor', text: tutorText };
    const learner = learnerMessage(input);
    this.storage.transactionSync(() => {
      if (learner) this.writeMessage(topic, skill, learner);
      this.writeMessage(topic, skill, tutor);
      const level = this.recordEvidence(skill, learner, reply);
      if (reply.card) {
        const { prompt, answer } = reply.card;
        const saved = this.hooks.saveCard({ topicId: topic.id, topicName: topic.name, skillId: skill.id, sourceId: tutor.id, prompt, answer });
        sql.exec('INSERT OR IGNORE INTO tutor_saved (skill_id, id, prompt) VALUES (?, ?, ?)', skill.id, saved.id, saved.prompt);
      }
      const next = this.nextCheck(skill, input, reply, tutor.id);
      sql.exec('UPDATE tutor_skills SET level = ?, question = ?, question_id = ?, assisted = ?, placement_left = ? WHERE id = ?',
        level, next.question, next.id, next.assisted, next.placement, skill.id);
      sql.exec("UPDATE tutor_operations SET status = 'done' WHERE id = ?", input.id);
    });
  }

  private writeMessage(topic: Topic, skill: Skill, message: Message): void {
    this.storage.sql.exec('INSERT INTO tutor_messages (id, skill_id, role, text) VALUES (?, ?, ?, ?)', message.id, skill.id, message.role, message.text);
    this.hooks.indexLesson({
      topicId: topic.id, skillId: skill.id, sourceId: message.id, title: `${topic.name} / ${skill.name}`, text: message.text,
    });
  }

  private recordEvidence(skill: SkillRow, learner: Message | undefined, { assessment }: Reply): SkillLevel {
    if (!assessment || !learner || !skill.question || !skill.question_id) return skill.level;
    const key = normalize(skill.question);
    const { grade, quote } = assessment;
    const sql = this.storage.sql;
    sql.exec(`INSERT INTO tutor_evidence (answer_id, skill_id, check_id, check_key, grade, quote, assisted) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      learner.id, skill.id, skill.question_id, key, grade, quote, skill.assisted);
    if (skill.level === 'Independent') return skill.level;
    if (grade === 'demonstrated' && !skill.assisted) {
      const [other] = sql.exec(`SELECT 1 FROM tutor_evidence WHERE skill_id = ? AND check_key <> ?
        AND grade = 'demonstrated' AND assisted = 0 LIMIT 1`, skill.id, key).toArray();
      if (other) return 'Independent';
    }
    return 'Practiced';
  }

  private nextCheck(skill: SkillRow, input: TurnInput, reply: Reply, sourceId: string) {
    const fresh = { question: reply.question, id: reply.question ? sourceId : null };
    const repeated = reply.question && skill.question && normalize(reply.question) === normalize(skill.question);
    switch (input.kind) {
      case 'start':
        return { ...fresh, assisted: 0, placement: input.placement ? 3 : 0 };
      case 'hint':
        return { question: skill.question, id: skill.question_id, assisted: 1, placement: skill.placement_left };
      case 'tell':
        return { ...fresh, assisted: 1, placement: 0 };
      case 'easier':
      case 'harder':
        return { ...fresh, assisted: repeated ? 1 : skill.assisted, placement: skill.placement_left };
      case 'answer': {
        if (!reply.question) return { ...fresh, assisted: 1, placement: 0 };
        const placement = skill.question ? Math.max(0, skill.placement_left - 1) : skill.placement_left;
        // Neither a rephrased cue after a miss nor a question just answered is an independent check.
        const assisted = repeated ? 1 : skill.question
          ? Number(!placement && reply.assessment?.grade !== 'demonstrated')
          : skill.assisted;
        return { ...fresh, assisted, placement };
      }
    }
  }
}
