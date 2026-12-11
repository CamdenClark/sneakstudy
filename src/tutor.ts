import type { DurableObject } from 'cloudflare:workers';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, type ConversationId, type Storage } from '@earendil-works/pi-durable';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle, LifecycleCapability, type LifecycleJobContext } from 'agents/lifecycle';
import type { Job, Lesson, Message, PlacementAssessment, Skill, SkillLevel, Topic, TopicDetail, TurnInput } from './shared';
import {
  LESSON_INSTRUCTIONS, PLACEMENT_INSTRUCTIONS, PLACEMENT_OPTIONS, PLACEMENT_QUESTIONS, PLANNING_INSTRUCTIONS,
  lessonPrompt, normalize, parsePlacement, parsePlan, parseReply, type PlacementQuestion, type Reply, type TeachingTurn,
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
  started: number;
};
type Operation = {
  id: string;
  topic_id: string;
  skill_id: string | null;
  input: string | null;
  status: Job['status'];
  error: string | null;
};
type NewOperation = Omit<Operation, 'status' | 'error'>;
type Choice = Extract<TurnInput, { kind: 'choice' }>;
type SavedQuestion = PlacementQuestion & { id: string };
type PlacementRow = { answered: number; correct: number; questions: string };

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
    case 'choice':
      if (!Number.isInteger(input.option) || input.option < 0 || input.option >= PLACEMENT_OPTIONS) {
        throw new TutorError(400, 'Choose one of the available options.');
      }
      return { id, kind: 'choice', questionId: operationId(input.questionId), option: input.option };
    case 'answer':
      return { id, kind: 'answer', text: textInput(input.text, 'Answer', 4000) };
    case 'hint':
    case 'tell':
      return { id, kind: input.kind };
    default:
      throw new TutorError(400, 'Unrecognized lesson action.');
  }
}

function isTeachingTurn(input: TurnInput): input is TeachingTurn {
  return input.kind === 'start' || input.kind === 'answer' || input.kind === 'hint' || input.kind === 'tell';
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
      CREATE TABLE IF NOT EXISTS tutor_placements (
        skill_id TEXT PRIMARY KEY REFERENCES tutor_skills(id),
        operation_id TEXT NOT NULL REFERENCES tutor_operations(id),
        session TEXT NOT NULL,
        questions TEXT,
        answered INTEGER NOT NULL DEFAULT 0,
        correct INTEGER NOT NULL DEFAULT 0
      );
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

  async createTopic(name: string, id: string): Promise<Topic> {
    const topic = { id: operationId(id), name: textInput(name, 'Topic name', 120) };
    await this.admit({ id: topic.id, topic_id: topic.id, skill_id: null, input: JSON.stringify({ name: topic.name }) }, topic);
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
    const operation = { id: turn.id, topic_id: topicId, skill_id: skillId, input: JSON.stringify(turn) };
    if (turn.kind === 'choice') this.gradeChoice(operation, skillId, turn);
    else await this.admit(operation);
    return this.lesson(topicId, skillId);
  }

  private async admit(operation: NewOperation, create?: Topic): Promise<void> {
    const prior = this.admission(operation);
    if (prior) return this.recover(prior);
    const key = await this.hooks.getKey();
    if (key) await this.lifecycle.start();
    // Another request may have been admitted while checking the key or starting Lifecycle.
    const afterStartup = this.admission(operation);
    if (afterStartup) return this.recover(afterStartup);
    if (!key) throw new TutorError(400, 'Connect OpenRouter to start planning or tutoring.');
    if (create) {
      this.storage.transactionSync(() => {
        const [inserted] = this.storage.sql.exec(`INSERT INTO tutor_topics (id, name) VALUES (?, ?)
          ON CONFLICT(id) DO NOTHING RETURNING id`, create.id, create.name).toArray();
        if (!inserted) throw new TutorError(409, 'This topic ID was already used.');
        this.insertOperation(operation);
      });
    } else {
      this.insertOperation(operation);
    }
    // Queue the alarm before returning; GET also restores a missing queue entry from the persisted operation.
    await this.jobs.ensure(operation.id);
  }

  private insertOperation(operation: NewOperation, status: Job['status'] = 'pending'): void {
    this.storage.sql.exec('INSERT INTO tutor_operations (id, topic_id, skill_id, input, status) VALUES (?, ?, ?, ?, ?)',
      operation.id, operation.topic_id, operation.skill_id, operation.input, status);
  }

  private replay({ id, topic_id, skill_id, input }: NewOperation): Operation | undefined {
    const prior = this.operation(id);
    if (prior) {
      if (prior.topic_id !== topic_id || prior.skill_id !== skill_id || prior.input !== input) {
        throw new TutorError(409, 'This operation ID was already used for a different request.');
      }
      return prior;
    }
  }

  private idleOperation(topicId: string, skillId: string | null): Operation | undefined {
    const latest = this.latest(topicId, skillId);
    if (latest?.status === 'pending') throw new TutorError(409, 'There is already a request in progress.');
    return latest;
  }

  private admission(operation: NewOperation): Operation | undefined {
    const prior = this.replay(operation);
    if (prior) return prior;
    const { topic_id, skill_id, input } = operation;
    const latest = this.idleOperation(topic_id, skill_id);
    if (skill_id === null) {
      if (latest?.status === 'done') throw new TutorError(409, 'This topic already has a skill map.');
    } else {
      const turn: TurnInput = JSON.parse(input!);
      const skill = this.skill(topic_id, skill_id);
      if (turn.kind === 'start') {
        if (skill.started) throw new TutorError(409, 'This lesson has already started.');
        const placement = this.placement(skill_id);
        if (placement) {
          if (placement.answered < PLACEMENT_QUESTIONS) throw new TutorError(409, 'Finish the placement assessment first.');
          if (turn.placement) throw new TutorError(409, 'The placement assessment is already complete.');
        }
      } else if (!skill.started) {
        throw new TutorError(409, 'Start the lesson first.');
      }
    }
  }

  private gradeChoice(operation: NewOperation, skillId: string, choice: Choice): void {
    this.storage.transactionSync(() => {
      if (this.replay(operation)) return;
      this.idleOperation(operation.topic_id, skillId);
      const placement = this.placement(skillId);
      if (!placement || placement.answered >= PLACEMENT_QUESTIONS) {
        throw new TutorError(409, 'There is no active placement assessment.');
      }
      const question = (JSON.parse(placement.questions) as SavedQuestion[])[placement.answered];
      if (question.id !== choice.questionId) throw new TutorError(409, 'This placement question is no longer current.');
      this.storage.sql.exec('UPDATE tutor_placements SET answered = answered + 1, correct = correct + ? WHERE skill_id = ?',
        Number(choice.option === question.correct), skillId);
      this.insertOperation(operation, 'done');
    });
  }

  private topic(id: string): TopicRow {
    const [topic] = this.storage.sql.exec<TopicRow>('SELECT id, name, session FROM tutor_topics WHERE id = ?', id).toArray();
    if (!topic) throw new TutorError(404, 'Topic not found.');
    return topic;
  }

  private skill(topicId: string, skillId: string): SkillRow {
    const [skill] = this.storage.sql.exec<SkillRow>(`SELECT id, name, level, session, question, question_id, assisted, placement_left,
      placement_left = 0 AND EXISTS (SELECT 1 FROM tutor_messages WHERE skill_id = tutor_skills.id) AS started
      FROM tutor_skills WHERE topic_id = ? AND id = ?`, topicId, skillId).toArray();
    if (!skill) throw new TutorError(404, 'Skill not found.');
    return skill;
  }

  private placement(skillId: string): PlacementRow | undefined {
    return this.storage.sql.exec<PlacementRow>(`SELECT answered, correct, questions FROM tutor_placements
      WHERE skill_id = ? AND questions IS NOT NULL`, skillId).toArray()[0];
  }

  private placementView(skillId: string): PlacementAssessment | null {
    const placement = this.placement(skillId);
    if (!placement) return null;
    if (placement.answered === PLACEMENT_QUESTIONS) {
      return { status: 'complete', correct: placement.correct, total: PLACEMENT_QUESTIONS };
    }
    const { id, question: text, options } = (JSON.parse(placement.questions) as SavedQuestion[])[placement.answered];
    return { status: 'active', number: placement.answered + 1, total: PLACEMENT_QUESTIONS, question: { id, text, options } };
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
    const skill = this.skill(topicId, skillId);
    const turn = this.latest(topicId, skillId);
    const messages = this.storage.sql.exec<Row<Message>>('SELECT id, role, text FROM tutor_messages WHERE skill_id = ? ORDER BY seq', skillId).toArray();
    // Project only the latest uncommitted answer, so retrying a failed turn adds no duplicate.
    if (turn?.input && turn.status !== 'done') {
      const learner = learnerMessage(JSON.parse(turn.input));
      if (learner) messages.push(learner);
    }
    const saved = this.storage.sql.exec<SavedCard>('SELECT id, prompt FROM tutor_saved WHERE skill_id = ? ORDER BY seq', skillId).toArray();
    const started = Boolean(skill.started);
    return { messages, turn: job(turn), saved, started, placement: started ? null : this.placementView(skillId) };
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
    const input: TurnInput | null = skill ? JSON.parse(operation.input!) : null;
    if (input && !isTeachingTurn(input)) {
      this.fail(id, JOB_FAILURE);
      return true;
    }
    if (skill?.placement_left && input?.kind !== 'start') {
      // Do not resume a queued free-text placement turn from before the quiz rollout.
      this.fail(id, 'Restart or skip placement to continue.');
      return true;
    }
    const quiz = input?.kind === 'start' && input.placement;
    const scope = skill ?? topic;
    const sql = this.storage.sql;
    const existingSession = quiz
      ? sql.exec<{ session: string }>('SELECT session FROM tutor_placements WHERE skill_id = ? AND operation_id = ?',
        scope.id, id).toArray()[0]?.session ?? null
      : scope.session;
    let sessionId = existingSession;
    if (sessionId === null) {
      const instructions = quiz ? PLACEMENT_INSTRUCTIONS : skill ? LESSON_INSTRUCTIONS : PLANNING_INSTRUCTIONS;
      const session = await this.pi.sessions.create({ agent: quiz ? { instructions, tools: [] } : { instructions } });
      sessionId = session.id;
      if (quiz) {
        sql.exec(`INSERT INTO tutor_placements (skill_id, operation_id, session) VALUES (?, ?, ?)
          ON CONFLICT(skill_id) DO UPDATE SET operation_id = excluded.operation_id, session = excluded.session`,
        scope.id, id, sessionId);
      } else if (skill) sql.exec('UPDATE tutor_skills SET session = ? WHERE id = ?', sessionId, skill.id);
      else sql.exec('UPDATE tutor_topics SET session = ? WHERE id = ?', sessionId, topic.id);
    } else {
      // Let Pi reopen after a storage fault before reading the current store.
      await this.pi.pi();
    }
    const session = this.pi.session(sessionId);
    const submission = await this.piStore.submissionByRequest(Number(sessionId) as ConversationId, id, BACKGROUND_CONTEXT);
    const question = input?.kind === 'start' ? null : skill?.question ?? null;
    if (!submission) {
      let prompt: string;
      if (skill && input && !quiz) {
        if (existingSession !== null) {
          // Existing tutor sessions keep their transcript but use the current teaching policy.
          const conversation = await this.pi.conversation(sessionId);
          await conversation.configure({ instructions: LESSON_INSTRUCTIONS }, BACKGROUND_CONTEXT);
        }
        const placement = input.kind === 'start' ? this.placement(skill.id) : undefined;
        prompt = lessonPrompt(topic.name, skill.name, input, question,
          placement && { correct: placement.correct, total: PLACEMENT_QUESTIONS });
      } else {
        prompt = JSON.stringify(skill ? { topic: topic.name, skill: skill.name } : { topic: topic.name });
      }
      await session.submit(prompt, { operationId: id, entry: { kind: 'sneakstudy.input' } });
      return false;
    }
    if (submission.status === 'queued' || submission.status === 'placed') return false;
    const result = await session.wait(id);
    if (result.status === 'unanswered') {
      this.fail(id, result.reason === 'model_error' || result.reason === 'no_model' ? PROVIDER_FAILURE : JOB_FAILURE);
    } else if (quiz) {
      const questions = parsePlacement(result.text ?? '');
      if (questions) this.finishPlacement(scope.id, id, questions);
      else this.fail(id, RESPONSE_FAILURE);
    } else if (skill && input) {
      const reply = parseReply(result.text ?? '', input, question);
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

  private finishPlacement(skillId: string, id: string, questions: PlacementQuestion[]): void {
    const sql = this.storage.sql;
    const saved = questions.map(question => ({ ...question, id: crypto.randomUUID() }));
    this.storage.transactionSync(() => {
      sql.exec('UPDATE tutor_placements SET questions = ? WHERE skill_id = ?', JSON.stringify(saved), skillId);
      sql.exec("UPDATE tutor_operations SET status = 'done' WHERE id = ?", id);
    });
  }

  private finishTurn(topic: Topic, skill: SkillRow, input: TeachingTurn, reply: Reply): void {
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
      sql.exec('UPDATE tutor_skills SET level = ?, question = ?, question_id = ?, assisted = ?, placement_left = 0 WHERE id = ?',
        level, next.question, next.id, next.assisted, skill.id);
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

  private nextCheck(skill: SkillRow, input: TeachingTurn, reply: Reply, sourceId: string) {
    const fresh = { question: reply.question, id: reply.question ? sourceId : null };
    switch (input.kind) {
      case 'start':
        return { ...fresh, assisted: 0 };
      case 'hint':
        return { question: skill.question, id: skill.question_id, assisted: 1 };
      case 'tell':
        return { ...fresh, assisted: 1 };
      case 'answer': {
        if (!reply.question) return { ...fresh, assisted: 1 };
        const repeated = skill.question && normalize(reply.question) === normalize(skill.question);
        // Neither a rephrased cue after a miss nor a question just answered is an independent check.
        const assisted = repeated ? 1 : skill.question
          ? Number(reply.assessment?.grade !== 'demonstrated')
          : skill.assisted;
        return { ...fresh, assisted };
      }
    }
  }
}
