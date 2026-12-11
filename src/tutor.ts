import type { DurableObject } from 'cloudflare:workers';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, type ConversationId, type Storage } from '@earendil-works/pi-durable';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle, LifecycleCapability, type LifecycleJobContext } from 'agents/lifecycle';
import { TUTOR_MODEL, tutorCompletionsApi } from './model';
import { applyLessonTurn, lessonDocument, type LessonEvidence, type LessonState } from './lesson-document';
import type { Diagnostic, DiagnosticInput, DiagnosticProgress, Job, Lesson, Message, Skill, SkillLevel, Topic, TopicDetail, TurnInput } from './shared';
import { DIAGNOSTIC_OPTIONS, DIAGNOSTIC_QUESTIONS, tutorArtifacts, tutorOutput, tutorTools,
  type DiagnosticQuestion, type Opening, type Reply,
} from './tutor-artifacts';
import {
  DIAGNOSTIC_INSTRUCTIONS, LESSON_INSTRUCTIONS, PLANNING_INSTRUCTIONS, PREPARATION_INSTRUCTIONS,
  lessonPrompt, validateDiagnostic, validateOpenings, validatePlan, validateReply, type Concept,
} from './tutor-prompts';

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const JOB_PREFIX = 'sneakstudy-tutor:';
const PROVIDER_FAILURE = 'The tutor couldn’t finish. Check your OpenRouter credits or reconnect in Settings, then try again.';
const RESPONSE_FAILURE = 'The tutor’s reply wasn’t usable. Please try again.';
const JOB_FAILURE = 'The tutor couldn’t finish. Please try again.';
const THINKING_LEVEL = 'low';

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
type SkillRow = Row<Pick<Skill, 'id' | 'name' | 'level'>> & {
  session: string | null;
  question: string | null;
  question_id: string | null;
  assisted: number;
  placement_left: number;
  started: number;
};
type Lane = 'plan' | 'diagnostic' | 'choice' | 'preparation' | 'lesson';
type Operation = {
  id: string;
  topic_id: string;
  skill_id: string | null;
  lane: Lane;
  input: string | null;
  status: Job['status'];
  error: string | null;
};
type NewOperation = Omit<Operation, 'status' | 'error'>;
type Choice = Extract<DiagnosticInput, { kind: 'choice' }>;
type SavedQuestion = DiagnosticQuestion & { id: string };
type PlacementRow = { answered: number; correct: number; questions: string };

// A null projection denotes a lesson written before Pi documents.
const STARTED = 'COALESCE(s.lesson_started, s.placement_left = 0 AND EXISTS (SELECT 1 FROM tutor_messages WHERE skill_id = s.id))';

function concept({ question, options, correct }: SavedQuestion): Concept {
  return { question, answer: options[correct] };
}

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
      return { id, kind: 'start' };
    case 'answer':
      return { id, kind: 'answer', text: textInput(input.text, 'Answer', 4000) };
    case 'hint':
    case 'tell':
      return { id, kind: input.kind };
    default:
      throw new TutorError(400, 'Unrecognized lesson action.');
  }
}

function cleanDiagnostic(input: DiagnosticInput): DiagnosticInput {
  const id = operationId(input?.id);
  if (input.kind === 'prepare') return { id, kind: 'prepare' };
  if (input.kind !== 'choice') throw new TutorError(400, 'Unrecognized diagnostic action.');
  if (!Number.isInteger(input.option) || input.option < 0 || input.option >= DIAGNOSTIC_OPTIONS) {
    throw new TutorError(400, 'Choose one of the available options.');
  }
  return { id, kind: 'choice', questionId: operationId(input.questionId), option: input.option };
}

function learnerMessage(input: TurnInput): Message | undefined {
  return input.kind === 'answer' ? { id: `${input.id}:learner`, role: 'learner', text: input.text } : undefined;
}

class TutorJobs extends LifecycleCapability {
  constructor(
    private readonly advance: (id: string) => Promise<boolean>,
    private readonly fail: (id: string, message: string) => void,
    private readonly pending: () => string[],
  ) {
    super('sneakstudy-tutor');
  }

  async onStart(): Promise<void> {
    await this.ensureAll(this.pending());
  }

  async ensureAll(ids: string[]): Promise<void> {
    await Promise.all(ids.map(id => this.ensure(id)));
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
        lesson_started INTEGER,
        UNIQUE (topic_id, position)
      );
      CREATE TABLE IF NOT EXISTS tutor_operations (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        topic_id TEXT NOT NULL REFERENCES tutor_topics(id),
        skill_id TEXT REFERENCES tutor_skills(id),
        lane TEXT NOT NULL,
        input TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT
      );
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
      CREATE TABLE IF NOT EXISTS tutor_preparations (
        operation_id TEXT PRIMARY KEY REFERENCES tutor_operations(id),
        session TEXT NOT NULL,
        published_message_id TEXT REFERENCES tutor_messages(id)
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
    // Preserve old quizzes, choices and teaching turns, including jobs already queued.
    if (!storage.sql.exec<{ name: string }>('PRAGMA table_info(tutor_operations)').toArray().some(column => column.name === 'lane')) {
      storage.transactionSync(() => {
        storage.sql.exec(`ALTER TABLE tutor_operations ADD COLUMN lane TEXT NOT NULL DEFAULT 'lesson';
          UPDATE tutor_operations SET lane = CASE
            WHEN skill_id IS NULL THEN 'plan'
            WHEN json_extract(input, '$.kind') = 'choice' THEN 'choice'
            WHEN EXISTS (SELECT 1 FROM tutor_placements WHERE operation_id = tutor_operations.id)
              OR (json_extract(input, '$.kind') = 'start' AND json_extract(input, '$.placement') = 1) THEN 'diagnostic'
            ELSE 'lesson'
          END;
          DROP INDEX IF EXISTS tutor_operations_scope;`);
      });
    }
    if (!storage.sql.exec<{ name: string }>('PRAGMA table_info(tutor_skills)').toArray().some(column => column.name === 'lesson_started')) {
      storage.sql.exec('ALTER TABLE tutor_skills ADD COLUMN lesson_started INTEGER');
    }
    storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS tutor_operations_lane ON tutor_operations(topic_id, skill_id, lane, seq DESC);
      CREATE INDEX IF NOT EXISTS tutor_operations_pending ON tutor_operations(seq) WHERE status = 'pending';
    `);

    this.pi = new PiHarness({
      defaults: { model: TUTOR_MODEL, thinkingLevel: THINKING_LEVEL, maxTurns: 2 },
      harness: async ({ storage: piStore, context, instrument }) => {
        const models = createModels();
        models.setProvider(createProvider({
          id: TUTOR_MODEL.provider,
          baseUrl: TUTOR_MODEL.baseUrl,
          models: [TUTOR_MODEL],
          api: tutorCompletionsApi(),
          auth: { apiKey: {
            name: 'OpenRouter API key',
            resolve: async () => {
              const key = await this.hooks.getKey();
              return key ? { auth: { apiKey: key }, source: 'Sneakstudy' } : undefined;
            },
          } },
        }));
        const registry = createRegistry();
        registry.install(tutorArtifacts);
        const pi = await Harness.open(piStore, instrument({
          models,
          registry,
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
    this.jobs = new TutorJobs(id => this.advance(id), (id, message) => this.fail(id, message), () => this.pendingOperations());
    this.lifecycle = Lifecycle.install(host).use(this.pi).use(this.jobs);
  }

  listTopics(): Topic[] {
    return this.storage.sql.exec<Row<Topic>>('SELECT id, name FROM tutor_topics ORDER BY rowid DESC').toArray();
  }

  async createTopic(name: string, id: string): Promise<Topic> {
    const topic = { id: operationId(id), name: textInput(name, 'Topic name', 120) };
    await this.admit({ id: topic.id, topic_id: topic.id, skill_id: null, lane: 'plan', input: JSON.stringify({ name: topic.name }) }, topic);
    return topic;
  }

  async getTopic(topicId: string): Promise<TopicDetail> {
    const topic = this.topic(topicId);
    await this.recover(this.latest(topicId, null, 'plan'));
    return this.topicDetail(topic);
  }

  async plan(topicId: string, id: string): Promise<TopicDetail> {
    const topic = this.topic(topicId);
    await this.admit({ id: operationId(id), topic_id: topicId, skill_id: null, lane: 'plan', input: null });
    return this.topicDetail(topic);
  }

  async getLesson(topicId: string, skillId: string): Promise<Lesson> {
    this.skill(topicId, skillId);
    await Promise.all([
      this.recover(this.latest(topicId, skillId, 'lesson')),
      this.recover(this.latest(topicId, skillId, 'preparation')),
    ]);
    return this.lesson(topicId, skillId);
  }

  async turn(topicId: string, skillId: string, input: TurnInput): Promise<Lesson> {
    this.skill(topicId, skillId);
    const turn = cleanTurn(input);
    await this.admit({ id: turn.id, topic_id: topicId, skill_id: skillId, lane: 'lesson', input: JSON.stringify(turn) });
    return this.lesson(topicId, skillId);
  }

  async getDiagnostic(topicId: string, skillId: string): Promise<Diagnostic> {
    this.skill(topicId, skillId);
    await this.recover(this.latest(topicId, skillId, 'diagnostic'));
    return this.diagnosticView(topicId, skillId);
  }

  async diagnostic(topicId: string, skillId: string, input: DiagnosticInput): Promise<Diagnostic> {
    const skill = this.skill(topicId, skillId);
    const action = cleanDiagnostic(input);
    const operation = {
      id: action.id, topic_id: topicId, skill_id: skillId, input: JSON.stringify(action),
    };
    if (action.kind === 'choice') {
      await this.recover(this.gradeChoice({ ...operation, lane: 'choice' }, skill, action));
    } else {
      await this.admit({ ...operation, lane: 'diagnostic' });
    }
    return this.diagnosticView(topicId, skillId);
  }

  private async admit(operation: NewOperation, create?: Topic): Promise<void> {
    const prior = this.admission(operation);
    if (prior) return this.recover(prior);
    if (await this.publishOpening(operation)) return;
    const key = await this.hooks.getKey();
    if (key) await this.lifecycle.start();
    // Another request may have been admitted while checking the key or starting Lifecycle.
    const afterStartup = this.admission(operation);
    if (afterStartup) return this.recover(afterStartup);
    if (await this.publishOpening(operation)) return;
    if (!key) throw new TutorError(400, 'Connect OpenRouter to start planning or tutoring.');
    const finalPrior = this.admission(operation);
    if (finalPrior) return this.recover(finalPrior);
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
    // Startup also restores missing queue entries from persisted operations.
    await this.jobs.ensure(operation.id);
  }

  private insertOperation(operation: NewOperation, status: Job['status'] = 'pending'): void {
    this.storage.sql.exec('INSERT INTO tutor_operations (id, topic_id, skill_id, lane, input, status) VALUES (?, ?, ?, ?, ?, ?)',
      operation.id, operation.topic_id, operation.skill_id, operation.lane, operation.input, status);
  }

  private replay({ id, topic_id, skill_id, lane, input }: NewOperation): Operation | undefined {
    const prior = this.operation(id);
    if (prior) {
      if (prior.topic_id !== topic_id || prior.skill_id !== skill_id || prior.lane !== lane || prior.input !== input) {
        throw new TutorError(409, 'This operation ID was already used for a different request.');
      }
      return prior;
    }
  }

  private admission(operation: NewOperation): Operation | undefined {
    const prior = this.replay(operation);
    if (prior) return prior;
    const { topic_id, skill_id, lane, input } = operation;
    const latest = this.latest(topic_id, skill_id, lane);
    if (lane === 'diagnostic') return latest?.status !== 'failed' ? latest : undefined;
    if (latest?.status === 'pending') throw new TutorError(409, 'There is already a request in progress.');
    if (skill_id === null) {
      if (latest?.status === 'done') throw new TutorError(409, 'This topic already has a skill map.');
    } else {
      const turn: TurnInput = JSON.parse(input!);
      const skill = this.skill(topic_id, skill_id);
      if (turn.kind === 'start') {
        if (skill.started) throw new TutorError(409, 'This lesson has already started.');
        if (this.passed(skill_id)) {
          throw new TutorError(409, 'This skill’s diagnostic is already passed.');
        }
        const preparation = this.latest(topic_id, skill_id, 'preparation');
        if (preparation?.status === 'pending') return preparation;
      } else if (!skill.started) {
        throw new TutorError(409, 'Start the lesson first.');
      }
    }
  }

  private async publishOpening(operation: NewOperation): Promise<boolean> {
    const { topic_id, skill_id, lane, input } = operation;
    if (skill_id === null || lane !== 'lesson') return false;
    const turn: TurnInput = JSON.parse(input!);
    if (turn.kind !== 'start') return false;
    const opening = await this.preparedOpening(topic_id, skill_id);
    if (!opening) return false;
    // A concurrent request may have started the lesson during the snapshot read.
    const prior = this.admission(operation);
    if (prior) {
      await this.recover(prior);
      return true;
    }
    this.insertOperation(operation);
    await this.recover({ id: operation.id, status: 'pending' });
    const skill = this.skill(topic_id, skill_id);
    await this.finishTurn(this.topic(topic_id), skill, turn, {
      ...opening, assessment: null, card: null,
    }, await this.readLesson(skill), true);
    return true;
  }

  private async preparedOpening(topic_id: string, skill_id: string): Promise<Opening | undefined> {
    const preparation = this.latest(topic_id, skill_id, 'preparation');
    if (preparation?.status !== 'done') return;
    const placement = this.placement(skill_id);
    if (placement?.answered !== DIAGNOSTIC_QUESTIONS) return;
    const { session } = this.storage.sql.exec<{ session: string }>(
      'SELECT session FROM tutor_preparations WHERE operation_id = ?', preparation.id).one();
    const firstMiss = this.missedIndices(topic_id, skill_id, JSON.parse(placement.questions) as SavedQuestion[])[0];
    // Historical quiz rows can lack the original individual choices.
    if (firstMiss === undefined) return;
    const pi = await this.pi.pi();
    const state = await pi.snapshot(tutorOutput, Number(session) as ConversationId, BACKGROUND_CONTEXT);
    if (state?.operationId === preparation.id && state.artifact?.kind === 'preparation') {
      return validateOpenings(state.artifact.value.openings)?.[firstMiss];
    }
  }

  private gradeChoice(operation: NewOperation, skill: SkillRow, choice: Choice): Pick<Operation, 'id' | 'status'> | undefined {
    const skillId = skill.id;
    return this.storage.transactionSync(() => {
      const prior = this.replay(operation);
      const preparation = this.latest(operation.topic_id, skillId, 'preparation');
      if (prior) return preparation;
      const placement = this.placement(skillId);
      if (!placement || placement.answered >= DIAGNOSTIC_QUESTIONS) {
        throw new TutorError(409, 'There is no active diagnostic.');
      }
      const questions = JSON.parse(placement.questions) as SavedQuestion[];
      const question = questions[placement.answered];
      if (question.id !== choice.questionId) throw new TutorError(409, 'This diagnostic question is no longer current.');
      this.storage.sql.exec('UPDATE tutor_placements SET answered = answered + 1, correct = correct + ? WHERE skill_id = ?',
        Number(choice.option === question.correct), skillId);
      this.insertOperation(operation, 'done');
      if (preparation) return preparation;
      // The grade receipt and the single preparation request commit together.
      const prep = {
        id: crypto.randomUUID(), topic_id: operation.topic_id, skill_id: skillId, lane: 'preparation' as const,
        input: JSON.stringify({ topic: this.topic(operation.topic_id).name, skill: skill.name, questions: questions.map(concept) }),
      };
      this.insertOperation(prep);
      return { id: prep.id, status: 'pending' };
    });
  }

  private topic(id: string): TopicRow {
    const [topic] = this.storage.sql.exec<TopicRow>('SELECT id, name, session FROM tutor_topics WHERE id = ?', id).toArray();
    if (!topic) throw new TutorError(404, 'Topic not found.');
    return topic;
  }

  private skill(topicId: string, skillId: string): SkillRow {
    const [skill] = this.storage.sql.exec<SkillRow>(`SELECT id, name, level, session, question, question_id, assisted, placement_left,
      ${STARTED} AS started FROM tutor_skills s WHERE topic_id = ? AND id = ?`, topicId, skillId).toArray();
    if (!skill) throw new TutorError(404, 'Skill not found.');
    return skill;
  }

  private placement(skillId: string): PlacementRow | undefined {
    return this.storage.sql.exec<PlacementRow>(`SELECT answered, correct, questions FROM tutor_placements
      WHERE skill_id = ? AND questions IS NOT NULL`, skillId).toArray()[0];
  }

  private passed(skillId: string): boolean {
    return this.storage.sql.exec(`SELECT 1 FROM tutor_placements
      WHERE skill_id = ? AND answered = ? AND correct = answered`, skillId, DIAGNOSTIC_QUESTIONS).toArray().length !== 0;
  }

  private missedIndices(topicId: string, skillId: string, questions: SavedQuestion[]): number[] {
    const choices = this.storage.sql.exec<{ question_id: string; option: number }>(`SELECT
      json_extract(input, '$.questionId') AS question_id, json_extract(input, '$.option') AS option
      FROM tutor_operations WHERE topic_id = ? AND skill_id = ? AND lane = 'choice' AND status = 'done'`, topicId, skillId).toArray();
    const selected = new Map(choices.map(({ question_id, option }) => [question_id, option]));
    return questions.flatMap(({ id, correct }, index) => selected.has(id) && selected.get(id) !== correct ? [index] : []);
  }

  private diagnosticProgress(skillId: string): DiagnosticProgress | null {
    const placement = this.placement(skillId);
    if (!placement) return null;
    if (placement.answered === DIAGNOSTIC_QUESTIONS) {
      return { status: 'complete', correct: placement.correct, total: DIAGNOSTIC_QUESTIONS, passed: placement.correct === DIAGNOSTIC_QUESTIONS };
    }
    const { id, question: text, options } = (JSON.parse(placement.questions) as SavedQuestion[])[placement.answered];
    return { status: 'active', number: placement.answered + 1, total: DIAGNOSTIC_QUESTIONS, question: { id, text, options } };
  }

  private diagnosticView(topicId: string, skillId: string): Diagnostic {
    return { generation: job(this.latest(topicId, skillId, 'diagnostic')), progress: this.diagnosticProgress(skillId) };
  }

  private operation(id: string): Operation | undefined {
    return this.storage.sql.exec<Operation>('SELECT id, topic_id, skill_id, lane, input, status, error FROM tutor_operations WHERE id = ?', id).toArray()[0];
  }

  private latest(topicId: string, skillId: string | null, lane: Lane): Operation | undefined {
    return this.storage.sql.exec<Operation>(`SELECT id, topic_id, skill_id, lane, input, status, error FROM tutor_operations
      WHERE topic_id = ? AND skill_id IS ? AND lane = ? ORDER BY seq DESC LIMIT 1`, topicId, skillId, lane).toArray()[0];
  }

  private pendingOperations(topicId?: string): string[] {
    const sql = this.storage.sql;
    const rows = topicId === undefined
      ? sql.exec<{ id: string }>("SELECT id FROM tutor_operations WHERE status = 'pending' ORDER BY seq")
      : sql.exec<{ id: string }>("SELECT id FROM tutor_operations WHERE status = 'pending' AND topic_id = ? AND lane = 'diagnostic' ORDER BY seq", topicId);
    return rows.toArray().map(row => row.id);
  }

  private topicDetail({ id, name }: Topic): TopicDetail {
    const rows = this.storage.sql.exec<Row<Omit<Skill, 'started'>> & { started: number }>(`SELECT s.id, s.name, s.level, ${STARTED} AS started,
      CASE
        WHEN p.answered = ${DIAGNOSTIC_QUESTIONS} THEN CASE WHEN p.correct = p.answered THEN 'passed' ELSE 'needs-lesson' END
        WHEN p.questions IS NOT NULL THEN 'ready'
        WHEN o.status = 'pending' THEN 'preparing'
        WHEN o.status = 'failed' THEN 'failed'
        ELSE 'unprepared'
      END AS diagnostic
      FROM tutor_skills s LEFT JOIN tutor_placements p ON p.skill_id = s.id
      LEFT JOIN tutor_operations o ON o.id = (
        SELECT id FROM tutor_operations WHERE topic_id = s.topic_id AND skill_id = s.id AND lane = 'diagnostic' ORDER BY seq DESC LIMIT 1
      )
      WHERE s.topic_id = ? ORDER BY s.position`, id).toArray();
    const skills = rows.map(row => ({ ...row, started: Boolean(row.started) }));
    return { id, name, skills, plan: job(this.latest(id, null, 'plan')) };
  }

  private async readLesson(skill: SkillRow): Promise<Readonly<LessonState>> {
    const pi = await this.pi.pi();
    const existing = await pi.snapshot(lessonDocument, skill.id, BACKGROUND_CONTEXT);
    if (existing) return existing;
    const sql = this.storage.sql;
    const messages = sql.exec<Row<Message>>('SELECT id, role, text FROM tutor_messages WHERE skill_id = ? ORDER BY seq', skill.id).toArray();
    const check = skill.question && skill.question_id ? { question: skill.question, id: skill.question_id } : null;
    const evidence = messages.length === 0 ? [] : sql.exec<Row<Omit<LessonEvidence, 'assisted'>> & { assisted: number }>(`
      SELECT answer_id AS answerId, check_id AS checkId, check_key AS checkKey, grade, quote, assisted
      FROM tutor_evidence WHERE skill_id = ?`, skill.id).toArray().map(item => ({ ...item, assisted: Boolean(item.assisted) }));
    const warmOpener = check && sql.exec('SELECT 1 FROM tutor_preparations WHERE published_message_id = ?', check.id).toArray().length
      ? check.id : null;
    const legacy: LessonState = {
      messages, check, evidence, warmOpener, level: skill.level, started: Boolean(skill.started),
      assisted: Boolean(skill.assisted), lastTurn: null,
    };
    if (!messages.length) return legacy;
    // The seed is used only once. A concurrent writer cannot overwrite an imported document.
    await pi.commit(async tx => { await tx.doc(lessonDocument, skill.id, legacy); }, BACKGROUND_CONTEXT);
    return (await pi.snapshot(lessonDocument, skill.id, BACKGROUND_CONTEXT))!;
  }

  private async lesson(topicId: string, skillId: string): Promise<Lesson> {
    const state = await this.readLesson(this.skill(topicId, skillId));
    const turn = this.latest(topicId, skillId, 'lesson');
    let messages = state.messages;
    // Project only the latest uncommitted answer, so retrying a failed turn adds no duplicate.
    if (turn?.input && turn.status !== 'done' && turn.id !== state.lastTurn?.id) {
      const learner = learnerMessage(JSON.parse(turn.input));
      if (learner) messages = [...messages, learner];
    }
    const saved = this.storage.sql.exec<SavedCard>('SELECT id, prompt FROM tutor_saved WHERE skill_id = ? ORDER BY seq', skillId).toArray();
    const { started } = state;
    const prep = started ? undefined : this.latest(topicId, skillId, 'preparation');
    const preparation = prep && !this.passed(skillId) ? job(prep) : null;
    return { messages, turn: job(turn), saved, started, preparation };
  }

  private async recover(operation: Pick<Operation, 'id' | 'status'> | undefined): Promise<void> {
    if (operation?.status === 'pending') {
      await this.lifecycle.start();
      if (this.operation(operation.id)?.status === 'pending') await this.jobs.ensure(operation.id);
    }
  }

  private async advance(id: string): Promise<boolean> {
    const operation = this.operation(id);
    if (operation?.status !== 'pending') {
      // The plan job is a durable wake for its new quiz jobs even across a
      // crash after committing the map and before handing them to Lifecycle.
      if (operation?.lane === 'plan' && operation.status === 'done') {
        await this.jobs.ensureAll(this.pendingOperations(operation.topic_id));
      }
      return true;
    }
    const topic = this.topic(operation.topic_id);
    const skill = operation.skill_id === null ? null : this.skill(topic.id, operation.skill_id);
    const { lane } = operation;
    if (lane === 'choice') return true;
    const input: TurnInput | null = lane === 'lesson' ? JSON.parse(operation.input!) : null;
    if (input && input.kind !== 'start' && skill?.placement_left) {
      // Don't resume a queued free-text placement turn from before multiple-choice diagnostics.
      this.fail(id, 'Start the lesson to continue.');
      return true;
    }
    const lesson = skill && input ? await this.readLesson(skill) : undefined;
    if (this.operation(id)?.status !== 'pending') return true;
    if (lesson?.lastTurn?.id === id && skill && input) {
      // A document write can outlive the job invocation that writes its SQL projections.
      this.projectTurn(topic, skill, id, lesson.level, lesson.messages.at(-1)!,
        input.kind === 'answer' ? lesson.messages.at(-2) : undefined, lesson.lastTurn.card);
      return true;
    }
    if (skill && lesson && input?.kind === 'start') {
      const opening = await this.preparedOpening(topic.id, skill.id);
      if (opening) {
        await this.finishTurn(topic, skill, input, { ...opening, assessment: null, card: null }, lesson, true);
        return true;
      }
    }
    const sql = this.storage.sql;
    const instructions = lane === 'diagnostic' ? DIAGNOSTIC_INSTRUCTIONS
      : lane === 'preparation' ? PREPARATION_INSTRUCTIONS
        : lane === 'lesson' ? LESSON_INSTRUCTIONS : PLANNING_INSTRUCTIONS;
    const tools = [tutorTools[lane]];
    const existingSession = lane === 'diagnostic'
      ? sql.exec<{ session: string }>('SELECT session FROM tutor_placements WHERE operation_id = ?', id).toArray()[0]?.session
      : lane === 'preparation'
        ? sql.exec<{ session: string }>('SELECT session FROM tutor_preparations WHERE operation_id = ?', id).toArray()[0]?.session
        : (skill ?? topic).session ?? undefined;
    let sessionId = existingSession;
    if (sessionId === undefined) {
      const session = await this.pi.sessions.create({ agent: { instructions, tools } });
      sessionId = session.id;
      if (lane === 'diagnostic') {
        sql.exec(`INSERT INTO tutor_placements (skill_id, operation_id, session) VALUES (?, ?, ?)
          ON CONFLICT(skill_id) DO UPDATE SET operation_id = excluded.operation_id, session = excluded.session`,
        skill!.id, id, sessionId);
      } else if (lane === 'preparation') {
        sql.exec('INSERT INTO tutor_preparations (operation_id, session) VALUES (?, ?)', id, sessionId);
      } else if (skill) sql.exec('UPDATE tutor_skills SET session = ? WHERE id = ?', sessionId, skill.id);
      else sql.exec('UPDATE tutor_topics SET session = ? WHERE id = ?', sessionId, topic.id);
    }
    const pi = await this.pi.pi();
    const conversationId = Number(sessionId) as ConversationId;
    const session = this.pi.session(sessionId);
    const submission = await this.piStore.submissionByRequest(conversationId, id, BACKGROUND_CONTEXT);
    const question = input?.kind === 'start' ? null : lesson?.check?.question ?? null;
    if (!submission) {
      if (existingSession !== undefined) {
        // New submissions use the configured model while retaining the transcript.
        const conversation = await this.pi.conversation(sessionId);
        await conversation.configure({
          model: { provider: TUTOR_MODEL.provider, modelId: TUTOR_MODEL.id },
          thinkingLevel: THINKING_LEVEL,
          maxTurns: 2,
          instructions,
          tools,
        }, BACKGROUND_CONTEXT);
      }
      await pi.commit(async tx => {
        const output = await tx.doc(tutorOutput, conversationId);
        output.operationId = id;
        output.artifact = null;
      }, BACKGROUND_CONTEXT);
      const prompt = lane === 'preparation' ? operation.input!
        : skill && input && lesson ? this.teachingPrompt(topic, skill, input, lesson, question)
          : JSON.stringify(skill ? { topic: topic.name, skill: skill.name } : { topic: topic.name });
      await session.submit(prompt, { operationId: id, entry: { kind: 'sneakstudy.input' } });
      return false;
    }
    if (submission.status === 'queued' || submission.status === 'placed') return false;
    const state = await pi.snapshot(tutorOutput, conversationId, BACKGROUND_CONTEXT);
    const artifact = state?.operationId === id ? state.artifact : null;
    if (!artifact || artifact.kind !== lane) {
      console.warn('Sneakstudy tutor generation failed', { lane, reason: submission.reason ?? 'no_publication' });
      this.fail(id, submission.reason === 'model_error' || submission.reason === 'no_model' ? PROVIDER_FAILURE : RESPONSE_FAILURE);
    } else if (artifact.kind === 'diagnostic') {
      const questions = validateDiagnostic(artifact.value.questions);
      if (questions) this.finishDiagnostic(skill!.id, id, questions);
      else this.fail(id, RESPONSE_FAILURE);
    } else if (artifact.kind === 'preparation') {
      if (validateOpenings(artifact.value.openings)) this.complete(id);
      else this.fail(id, RESPONSE_FAILURE);
    } else if (artifact.kind === 'lesson' && skill && input && lesson) {
      const reply = validateReply(artifact.value, input, question);
      if (reply) await this.finishTurn(topic, skill, input, reply, lesson);
      else this.fail(id, RESPONSE_FAILURE);
    } else if (artifact.kind === 'plan') {
      const skills = validatePlan(artifact.value.skills);
      if (skills) {
        this.finishPlan(topic.id, id, skills);
        await this.jobs.ensureAll(this.pendingOperations(topic.id));
      } else this.fail(id, RESPONSE_FAILURE);
    }
    return true;
  }

  private teachingPrompt(topic: Topic, skill: SkillRow, input: TurnInput, lesson: Readonly<LessonState>, question: string | null): string {
    const publishedOpener = lesson.warmOpener && lesson.check?.id === lesson.warmOpener
      ? lesson.messages.find(message => message.id === lesson.warmOpener)?.text : undefined;
    const placement = input.kind === 'start' || publishedOpener ? this.placement(skill.id) : undefined;
    if (placement?.answered !== DIAGNOSTIC_QUESTIONS) return lessonPrompt(topic.name, skill.name, input, question, undefined, publishedOpener);
    const questions = JSON.parse(placement.questions) as SavedQuestion[];
    const missed = this.missedIndices(topic.id, skill.id, questions).map(index => concept(questions[index]));
    return lessonPrompt(topic.name, skill.name, input, question,
      { correct: placement.correct, total: DIAGNOSTIC_QUESTIONS, missed }, publishedOpener);
  }

  private fail(id: string, error: string): void {
    this.storage.sql.exec("UPDATE tutor_operations SET status = 'failed', error = ? WHERE id = ? AND status = 'pending'", error, id);
  }

  private complete(id: string): void {
    this.storage.sql.exec("UPDATE tutor_operations SET status = 'done' WHERE id = ?", id);
  }

  private finishPlan(topicId: string, operationId: string, skills: string[]): void {
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      skills.forEach((name, position) => {
        const skillId = crypto.randomUUID();
        sql.exec('INSERT INTO tutor_skills (id, topic_id, name, position, lesson_started) VALUES (?, ?, ?, ?, 0)', skillId, topicId, name, position);
        this.insertOperation({ id: crypto.randomUUID(), topic_id: topicId, skill_id: skillId, lane: 'diagnostic', input: null });
      });
      this.complete(operationId);
    });
  }

  private finishDiagnostic(skillId: string, id: string, questions: DiagnosticQuestion[]): void {
    const sql = this.storage.sql;
    const saved = questions.map(question => ({ ...question, id: crypto.randomUUID() }));
    this.storage.transactionSync(() => {
      sql.exec('UPDATE tutor_placements SET questions = ? WHERE skill_id = ?', JSON.stringify(saved), skillId);
      this.complete(id);
    });
  }

  private async finishTurn(
    topic: Topic, skill: SkillRow, input: TurnInput, reply: Reply, seed: Readonly<LessonState>, warm = false,
  ): Promise<void> {
    const tutorText = reply.text && reply.question ? `${reply.text}\n\n${reply.question}` : reply.question ?? reply.text;
    const tutor: Message = { id: `${input.id}:tutor`, role: 'tutor', text: tutorText };
    const learner = learnerMessage(input);
    const pi = await this.pi.pi();
    const level = await pi.commit(async tx => {
      const state = await tx.doc(lessonDocument, skill.id, seed);
      if (this.operation(input.id)?.status !== 'pending') return;
      applyLessonTurn(state, input, reply, tutor, learner, warm);
      return state.level;
    }, BACKGROUND_CONTEXT);
    if (level) this.projectTurn(topic, skill, input.id, level, tutor, learner, reply.card);
  }

  private projectTurn(
    topic: Topic, skill: SkillRow, id: string, level: SkillLevel, tutor: Message, learner: Message | undefined, card: Reply['card'],
  ): void {
    const sql = this.storage.sql;
    const skillId = skill.id;
    this.storage.transactionSync(() => {
      if (this.operation(id)?.status !== 'pending') return;
      const index = (message: Message) => this.hooks.indexLesson({
        topicId: topic.id, skillId, sourceId: message.id, title: `${topic.name} / ${skill.name}`, text: message.text,
      });
      if (learner) index(learner);
      index(tutor);
      if (card) {
        const { prompt, answer } = card;
        const saved = this.hooks.saveCard({ topicId: topic.id, topicName: topic.name, skillId, sourceId: tutor.id, prompt, answer });
        sql.exec('INSERT OR IGNORE INTO tutor_saved (skill_id, id, prompt) VALUES (?, ?, ?)', skillId, saved.id, saved.prompt);
      }
      sql.exec('UPDATE tutor_skills SET level = ?, lesson_started = 1, placement_left = 0 WHERE id = ?', level, skillId);
      this.complete(id);
    });
  }

}
