import type { DurableObject } from 'cloudflare:workers';
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import {
  createRegistry, Harness, ResetEntry, type Conversation, type ConversationId, type ConversationWatch,
  type Cursor, type EntryId, type LiveState, type Storage,
} from '@earendil-works/pi-durable';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle, LifecycleCapability, type LifecycleJobContext } from 'agents/lifecycle';
import { TUTOR_MODEL, tutorCompletionsApi } from './model';
import { dreamExtension } from './dream';
import type { DreamParams, DreamSource, DreamTurn } from './dream-contract';
import { lessonDocument } from './lesson-document';
import { authoredLearner, authoredTutor, legacyMessage, lessonInput, recoveredTurn, textBlocks, transcriptText, warmOpening } from './lesson-transcript';
import type { Diagnostic, DiagnosticInput, DiagnosticProgress, Job, Lesson, Message, Skill, SkillLevel, Topic, TopicDetail, TurnInput } from './shared';
import { DIAGNOSTIC_OPTIONS, DIAGNOSTIC_QUESTIONS, tutorArtifacts, tutorOutput, tutorTools,
  type DiagnosticQuestion, type Opening, type Reply,
} from './tutor-artifacts';
import {
  DIAGNOSTIC_INSTRUCTIONS, PLANNING_INSTRUCTIONS, PREPARATION_INSTRUCTIONS,
  legacyReplyText, lessonInstructions, lessonPrompt, validateDiagnostic, validateOpenings, validatePlan, type Concept,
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
  queueDream(input: Omit<DreamParams, 'learnerId'>): Promise<void>;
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
  dream_pending: number;
};
type NewOperation = Omit<Operation, 'status' | 'error' | 'dream_pending'>;
type Choice = Extract<DiagnosticInput, { kind: 'choice' }>;
type SavedQuestion = DiagnosticQuestion & { id: string };
type PlacementRow = { answered: number; correct: number; questions: string };
type Transcript = { session: string; legacy_end: EntryId | null; adopted_operation: string };
type LessonReceipt = { id: string; action: TurnInput['kind']; tutor_entry: EntryId; learner_entry: EntryId | null };

const OPERATION_COLUMNS = 'id, topic_id, skill_id, lane, input, status, error, dream_pending';
const RECEIPT_COLUMNS = "id, json_extract(input, '$.kind') AS action, tutor_entry, learner_entry";
const DREAM_TURNS = 12;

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
  readonly pi: PiHarness;
  private readonly lifecycle: Lifecycle<Env>;
  private readonly jobs: TutorJobs;
  private piStore!: Storage;
  private readonly advancingLessons = new Map<string, Promise<boolean>>();
  private readonly lessonListeners = new Map<string, Set<() => void>>();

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
        error TEXT,
        tutor_entry INTEGER,
        learner_entry INTEGER,
        dream_pending INTEGER NOT NULL DEFAULT 0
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
      CREATE TABLE IF NOT EXISTS tutor_lesson_transcripts (
        skill_id TEXT PRIMARY KEY REFERENCES tutor_skills(id),
        session TEXT NOT NULL,
        legacy_end INTEGER,
        adopted_operation TEXT NOT NULL
      );
    `);
    // Preserve old quizzes, choices and teaching turns, including jobs already queued.
    const operationColumns = new Set(storage.sql.exec<{ name: string }>('PRAGMA table_info(tutor_operations)').toArray().map(column => column.name));
    if (!operationColumns.has('lane')) {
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
    for (const [column, declaration] of [
      ['tutor_entry', 'INTEGER'], ['learner_entry', 'INTEGER'], ['dream_pending', 'INTEGER NOT NULL DEFAULT 0'],
    ]) {
      if (!operationColumns.has(column)) storage.sql.exec(`ALTER TABLE tutor_operations ADD COLUMN ${column} ${declaration}`);
    }
    storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS tutor_operations_lane ON tutor_operations(topic_id, skill_id, lane, seq DESC);
      CREATE INDEX IF NOT EXISTS tutor_operations_pending ON tutor_operations(seq) WHERE status = 'pending';
      CREATE INDEX IF NOT EXISTS tutor_operations_dream_pending ON tutor_operations(seq) WHERE dream_pending = 1;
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
        registry.install(dreamExtension);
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

  async streamLesson(topicId: string, skillId: string, id: string, signal: AbortSignal): Promise<Response> {
    this.skill(topicId, skillId);
    const operation = this.operation(operationId(id));
    if (operation?.topic_id !== topicId || operation.skill_id !== skillId || operation.lane !== 'lesson') {
      throw new TutorError(404, 'Lesson operation not found.');
    }
    await this.recover(operation);
    const consumer = new AbortController();
    const abort = AbortSignal.any([signal, consumer.signal]);
    const context = withAbortSignal(abort, BACKGROUND_CONTEXT);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start: controller => {
        const send = (event: string, data: object) => {
          if (!abort.aborted) controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        };
        void this.observeLesson(operation.id, skillId, context, send).then(
          () => { if (!consumer.signal.aborted) controller.close(); },
          error => { if (!consumer.signal.aborted) controller.error(error); },
        );
      },
      cancel: () => consumer.abort(),
    });
    return new Response(stream, { headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
    } });
  }

  async dreamSource(topicId: string, skillId: string, id: string): Promise<DreamSource | null> {
    if (this.latestAnsweredLesson(topicId, skillId) !== id) return null;
    const transcript = this.transcript(skillId);
    if (!transcript) return null;
    const receipts = this.storage.sql.exec<LessonReceipt>(`SELECT ${RECEIPT_COLUMNS} FROM tutor_operations
      WHERE topic_id = ? AND skill_id = ? AND lane = 'lesson' AND status = 'done' AND tutor_entry IS NOT NULL
        AND seq <= (SELECT seq FROM tutor_operations WHERE id = ?)
      ORDER BY seq DESC LIMIT ?`, topicId, skillId, id, DREAM_TURNS).toArray();
    const turns = await this.readTurns(transcript, receipts.reverse());
    if (turns.at(-1)?.id !== id || this.latestAnsweredLesson(topicId, skillId) !== id) return null;
    return { topic: this.topicDetail(this.topic(topicId)), skillId, turns };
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
    await this.advanceLesson(this.operation(operation.id)!, opening);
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
    const [skill] = this.storage.sql.exec<SkillRow>(`SELECT id, name, level, session, placement_left,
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
    return this.storage.sql.exec<Operation>(`SELECT ${OPERATION_COLUMNS} FROM tutor_operations WHERE id = ?`, id).toArray()[0];
  }

  private latest(topicId: string, skillId: string | null, lane: Lane): Operation | undefined {
    return this.storage.sql.exec<Operation>(`SELECT ${OPERATION_COLUMNS} FROM tutor_operations
      WHERE topic_id = ? AND skill_id IS ? AND lane = ? ORDER BY seq DESC LIMIT 1`, topicId, skillId, lane).toArray()[0];
  }
  private latestAnsweredLesson(topicId: string, skillId: string): string | undefined {
    return this.storage.sql.exec<{ id: string }>(`SELECT id FROM tutor_operations
      WHERE topic_id = ? AND skill_id = ? AND lane = 'lesson' AND status = 'done' AND json_extract(input, '$.kind') = 'answer'
      ORDER BY seq DESC LIMIT 1`, topicId, skillId).toArray()[0]?.id;
  }

  private pendingOperations(topicId?: string): string[] {
    const sql = this.storage.sql;
    const rows = topicId === undefined
      ? sql.exec<{ id: string }>(`SELECT id FROM (
          SELECT id, seq FROM tutor_operations WHERE status = 'pending'
          UNION ALL SELECT id, seq FROM tutor_operations WHERE dream_pending = 1
        ) ORDER BY seq`)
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

  private async legacyLesson(skillId: string) {
    const pi = await this.pi.pi();
    return pi.snapshot(lessonDocument, skillId, BACKGROUND_CONTEXT);
  }

  private transcript(skillId: string): Transcript | undefined {
    return this.storage.sql.exec<Transcript>(`SELECT session, legacy_end, adopted_operation
      FROM tutor_lesson_transcripts WHERE skill_id = ?`, skillId).toArray()[0];
  }

  private sqlMessages(skillId: string): Message[] {
    return this.storage.sql.exec<Row<Message>>('SELECT id, role, text FROM tutor_messages WHERE skill_id = ? ORDER BY seq', skillId).toArray();
  }

  private async createTranscript(topic: Topic, skill: SkillRow, id: string, messages: readonly Message[]): Promise<Transcript> {
    let legacyEnd: EntryId | null = null;
    const adopted = new Map<string, { learner?: EntryId; tutor?: EntryId }>();
    const { id: session } = await this.pi.sessions.create({
      agent: { instructions: lessonInstructions(topic.name, skill.name), tools: [], maxTurns: 1 },
      init: async (tx, conversationId) => {
        const activeStart = Math.max(0, messages.length - 2 * DREAM_TURNS);
        for (const [index, message] of messages.entries()) {
          if (index === activeStart && index !== 0) {
            // Preserve the complete visible history without feeding the whole legacy archive to the model.
            await tx.appendEntry(conversationId, { kind: ResetEntry.kind, head: 'self' });
          }
          const { id: entry } = await tx.appendEntry(conversationId, {
            kind: legacyMessage.kind, data: { id: message.id },
            model: [message.role === 'learner' ? authoredLearner(message.text) : authoredTutor(message.text)],
          });
          legacyEnd = entry;
          const split = message.id.lastIndexOf(':');
          if (split < 0 || message.id.slice(split + 1) !== message.role) continue;
          const operation = message.id.slice(0, split);
          const pair = adopted.get(operation) ?? {};
          pair[message.role] = entry;
          adopted.set(operation, pair);
        }
      },
    });
    const sql = this.storage.sql;
    this.storage.transactionSync(() => {
      sql.exec('INSERT INTO tutor_lesson_transcripts (skill_id, session, legacy_end, adopted_operation) VALUES (?, ?, ?, ?)',
        skill.id, session, legacyEnd, id);
      for (const [operation, { learner, tutor }] of adopted) {
        if (tutor) sql.exec(`UPDATE tutor_operations SET tutor_entry = ?, learner_entry = ?
          WHERE id = ? AND skill_id = ? AND lane = 'lesson' AND status = 'done'`, tutor, learner ?? null, operation, skill.id);
      }
    });
    return { session, legacy_end: legacyEnd, adopted_operation: id };
  }

  private async readTurns(transcript: Transcript, receipts: readonly LessonReceipt[]): Promise<DreamTurn[]> {
    if (!receipts.length) return [];
    await this.pi.pi();
    const conversation = Number(transcript.session) as ConversationId;
    return Promise.all(receipts.map(async ({ id, action, tutor_entry, learner_entry }) => {
      const tutorRecord = await this.piStore.entry(conversation, tutor_entry, BACKGROUND_CONTEXT);
      const learnerRecord = learner_entry === tutor_entry ? tutorRecord : learner_entry === null ? undefined
        : await this.piStore.entry(conversation, learner_entry, BACKGROUND_CONTEXT);
      const tutor: Message = { id: `${id}:tutor`, role: 'tutor', text: transcriptText(tutorRecord?.entry, 'tutor') };
      const learner = learnerRecord && { id: `${id}:learner`, role: 'learner', text: transcriptText(learnerRecord.entry, 'learner') } as const;
      return learner ? { id, action, tutor, learner } : { id, action, tutor };
    }));
  }

  private async legacyPrefix(transcript: Transcript): Promise<Message[]> {
    const messages: Message[] = [];
    if (transcript.legacy_end === null) return messages;
    await this.pi.pi();
    const query = { conversationId: Number(transcript.session) as ConversationId, maxEntryId: transcript.legacy_end, order: 'ascending' } as const;
    let cursor: Cursor | undefined;
    do {
      const page = await this.piStore.scanEntries(query, 128, cursor, BACKGROUND_CONTEXT);
      for (const entry of page.items) {
        if (!legacyMessage.is(entry)) continue;
        const role = entry.model?.[0]?.role === 'user' ? 'learner' : 'tutor';
        messages.push({ id: entry.data.id, role, text: transcriptText(entry, role) });
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return messages;
  }

  private async lesson(topicId: string, skillId: string): Promise<Lesson> {
    const { started } = this.skill(topicId, skillId);
    const transcript = this.transcript(skillId);
    const turn = this.latest(topicId, skillId, 'lesson');
    const saved = this.storage.sql.exec<SavedCard>('SELECT id, prompt FROM tutor_saved WHERE skill_id = ? ORDER BY seq', skillId).toArray();
    const prep = started ? undefined : this.latest(topicId, skillId, 'preparation');
    const preparation = prep && !this.passed(skillId) ? job(prep) : null;
    let messages: Message[];
    if (transcript) {
      const receipts = this.storage.sql.exec<LessonReceipt>(`SELECT ${RECEIPT_COLUMNS} FROM tutor_operations
        WHERE topic_id = ? AND skill_id = ? AND lane = 'lesson' AND status = 'done' AND tutor_entry > ?
        ORDER BY seq`, topicId, skillId, transcript.legacy_end ?? 0).toArray();
      const [prefix, turns] = await Promise.all([this.legacyPrefix(transcript), this.readTurns(transcript, receipts)]);
      messages = prefix;
      for (const { learner, tutor } of turns) {
        if (learner) messages.push(learner);
        messages.push(tutor);
      }
    } else {
      const legacy = await this.legacyLesson(skillId);
      messages = legacy?.messages.slice() ?? this.sqlMessages(skillId);
      if (turn && turn.status !== 'done' && turn.id === legacy?.lastTurn?.id) {
        messages = messages.filter(({ id }) => id !== `${turn.id}:learner` && id !== `${turn.id}:tutor`);
      }
    }
    // Only the latest uncommitted answer is shown, so retrying doesn't duplicate failed input.
    if (turn?.input && turn.status !== 'done') {
      const learner = learnerMessage(JSON.parse(turn.input));
      if (learner) messages.push(learner);
    }
    return { messages, turn: job(turn), saved, started: Boolean(started), preparation };
  }

  private lessonChanged(id: string): void {
    for (const wake of this.lessonListeners.get(id) ?? []) wake();
  }

  private async observeLesson(
    id: string, skillId: string, context: Context, send: (event: string, data: object) => void,
  ): Promise<void> {
    const { abortSignal } = context;
    let changed = Promise.withResolvers<void>();
    const wake = () => changed.resolve();
    const listeners = this.lessonListeners.get(id) ?? new Set<() => void>();
    listeners.add(wake);
    this.lessonListeners.set(id, listeners);
    abortSignal?.addEventListener('abort', wake, { once: true });
    let watch: ConversationWatch | undefined;
    let final = false;
    let lastText = '';
    const text = (value: string) => {
      if (value !== lastText) {
        lastText = value;
        send('text', { text: value });
      }
    };
    try {
      while (!abortSignal?.aborted) {
        const next = changed.promise;
        const operation = this.operation(id);
        const transcript = this.transcript(skillId);
        if (operation?.status !== 'pending') {
          final = true;
          const receipt = operation?.status === 'done' && transcript && this.storage.sql.exec<LessonReceipt>(
            `SELECT ${RECEIPT_COLUMNS} FROM tutor_operations WHERE id = ? AND tutor_entry IS NOT NULL`, id).toArray()[0];
          if (receipt && transcript) text((await this.readTurns(transcript, [receipt]))[0].tutor.text);
          send('settled', {});
          return;
        }
        if (!watch && transcript) {
          const session = this.pi.session(transcript.session);
          await this.pi.pi();
          const submission = await this.piStore.submissionByRequest(Number(transcript.session) as ConversationId, id, context);
          if (submission?.type === 'input' && (submission.status === 'placed' || submission.status === 'queued')) {
            const attached = await session.watch({ min: 1 }, context);
            watch = attached;
            const showLive = (live: LiveState | undefined) => {
              if (final || !live?.run?.inputs.includes(submission.id)) return;
              const content = live.generation?.message?.content;
              if (content) text(textBlocks(content));
              else if (live.generation?.retry) text('');
            };
            // The watch starts at its acquisition revision and only emits changes after that.
            showLive(attached.value.docs['pi.live'] as LiveState | undefined);
            attached.start(async call => {
              if (call.kind === 'value') showLive(call.value.docs['pi.live'] as LiveState | undefined);
            });
            void attached.closed.then(end => {
              if (end.kind !== 'stopped' && end.kind !== 'aborted') {
                watch = undefined;
                wake();
              }
            });
          }
        }
        await next;
        changed = Promise.withResolvers<void>();
      }
    } catch (error) {
      if (!abortSignal?.aborted) throw error;
    } finally {
      listeners.delete(wake);
      if (!listeners.size) this.lessonListeners.delete(id);
      abortSignal?.removeEventListener('abort', wake);
      await watch?.stop();
    }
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
      // The durable job also owns the outbox: workflow scheduling cannot delay the lesson response.
      if (operation?.dream_pending && operation.skill_id) {
        const { topic_id: topicId, skill_id: skillId } = operation;
        try {
          await this.hooks.queueDream({ topicId, skillId, operationId: id });
        } catch {
          console.warn('Sneakstudy dream scheduling failed');
          return false;
        }
        this.storage.sql.exec('UPDATE tutor_operations SET dream_pending = 0 WHERE id = ?', id);
      }
      // A completed plan remains the durable wake for its new quiz jobs.
      if (operation?.lane === 'plan' && operation.status === 'done') {
        await this.jobs.ensureAll(this.pendingOperations(operation.topic_id));
      }
      return true;
    }
    if (operation.lane === 'lesson') return this.advanceLesson(operation);
    const topic = this.topic(operation.topic_id);
    const skill = operation.skill_id === null ? null : this.skill(topic.id, operation.skill_id);
    const { lane } = operation;
    if (lane === 'choice') return true;
    const sql = this.storage.sql;
    const instructions = lane === 'diagnostic' ? DIAGNOSTIC_INSTRUCTIONS
      : lane === 'preparation' ? PREPARATION_INSTRUCTIONS
        : PLANNING_INSTRUCTIONS;
    const tools = [tutorTools[lane]];
    const existingSession = lane === 'diagnostic'
      ? sql.exec<{ session: string }>('SELECT session FROM tutor_placements WHERE operation_id = ?', id).toArray()[0]?.session
      : lane === 'preparation'
        ? sql.exec<{ session: string }>('SELECT session FROM tutor_preparations WHERE operation_id = ?', id).toArray()[0]?.session
        : topic.session ?? undefined;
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
      } else sql.exec('UPDATE tutor_topics SET session = ? WHERE id = ?', sessionId, topic.id);
    }
    const pi = await this.pi.pi();
    const conversationId = Number(sessionId) as ConversationId;
    const session = this.pi.session(sessionId);
    const submission = await this.piStore.submissionByRequest(conversationId, id, BACKGROUND_CONTEXT);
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
        : JSON.stringify(lane === 'diagnostic' ? { topic: topic.name, skill: skill!.name } : { topic: topic.name });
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
    } else if (artifact.kind === 'plan') {
      const skills = validatePlan(artifact.value.skills);
      if (skills) {
        this.finishPlan(topic.id, id, skills);
        await this.jobs.ensureAll(this.pendingOperations(topic.id));
      } else this.fail(id, RESPONSE_FAILURE);
    }
    return true;
  }

  private advanceLesson(operation: Operation, opening?: Opening): Promise<boolean> {
    let pending = this.advancingLessons.get(operation.id);
    if (!pending) {
      pending = this.finishLessonOperation(operation, opening).finally(() => this.advancingLessons.delete(operation.id));
      this.advancingLessons.set(operation.id, pending);
    }
    return pending;
  }

  private async finishLessonOperation(operation: Operation, opening?: Opening): Promise<boolean> {
    const { id, topic_id: topicId, skill_id: skillId } = operation;
    if (this.operation(id)?.status !== 'pending') return true;
    const topic = this.topic(topicId);
    const skill = this.skill(topicId, skillId!);
    const input: TurnInput = JSON.parse(operation.input!);
    if (input.kind !== 'start' && skill.placement_left) {
      // Older free-text placement is not part of the multiple-choice diagnostic or the lesson.
      this.fail(id, 'Start the lesson to continue.');
      return true;
    }
    let transcript = this.transcript(skill.id);
    const adopting = !transcript || transcript.adopted_operation === id;
    const legacy = adopting ? await this.legacyLesson(skill.id) : undefined;
    const legacyTurn = legacy?.lastTurn?.id === id ? legacy.lastTurn : undefined;
    let recovered: string | null | undefined;
    if (legacyTurn) {
      recovered = legacy?.messages.at(-1)?.text;
    } else if (adopting && skill.session) {
      // Leave the original agent and tools untouched until a pre-deploy submission has settled.
      const conversation = Number(skill.session) as ConversationId;
      const submission = await this.piStore.submissionByRequest(conversation, id, BACKGROUND_CONTEXT);
      if (submission?.status === 'queued' || submission?.status === 'placed') return false;
      if (submission) {
        const pi = await this.pi.pi();
        const output = await pi.snapshot(tutorOutput, conversation, BACKGROUND_CONTEXT);
        recovered = output?.operationId === id && output.artifact?.kind === 'lesson' ? legacyReplyText(output.artifact.value, input) : null;
        if (!recovered) {
          this.fail(id, submission.reason === 'model_error' || submission.reason === 'no_model' ? PROVIDER_FAILURE : RESPONSE_FAILURE);
          return true;
        }
      }
    }
    if (!recovered && input.kind === 'start') opening ??= await this.preparedOpening(topicId, skill.id);
    if (!transcript) {
      let history = legacy?.messages ?? this.sqlMessages(skill.id);
      if (legacyTurn) history = history.filter(message => message.id !== `${id}:learner` && message.id !== `${id}:tutor`);
      transcript = await this.createTranscript(topic, skill, id, history);
    }
    const conversation = await this.pi.conversation(transcript.session);
    let submission = await this.piStore.submissionByRequest(conversation.id, id, BACKGROUND_CONTEXT);
    if (!submission) {
      if (recovered || opening) {
        const text = recovered ?? `${opening!.text}\n\n${opening!.question}`;
        const learner = learnerMessage(input);
        const recorded = await conversation.submit({ type: 'write', requestId: id, entry: {
          kind: recovered ? recoveredTurn.kind : warmOpening.kind,
          data: { operationId: id },
          model: learner ? [authoredLearner(learner.text), authoredTutor(text)] : [authoredTutor(text)],
        } }, BACKGROUND_CONTEXT);
        submission = await recorded.status(BACKGROUND_CONTEXT);
      } else {
        await conversation.configure({
          model: { provider: TUTOR_MODEL.provider, modelId: TUTOR_MODEL.id },
          thinkingLevel: THINKING_LEVEL, maxTurns: 1, instructions: lessonInstructions(topic.name, skill.name), tools: [],
        }, BACKGROUND_CONTEXT);
        const placement = input.kind === 'start' ? this.placement(skill.id) : undefined;
        const diagnostic = placement?.answered === DIAGNOSTIC_QUESTIONS ? {
          correct: placement.correct, total: DIAGNOSTIC_QUESTIONS,
          missed: this.missedConcepts(topicId, skill.id, placement.questions),
        } : undefined;
        await this.pi.session(transcript.session).submit(lessonPrompt(topic.name, skill.name, input, diagnostic), {
          operationId: id, entry: { kind: lessonInput.kind, data: { operationId: id, action: input.kind } },
        });
        this.lessonChanged(id);
        return false;
      }
    }
    if (submission.status === 'queued' || submission.status === 'placed') return false;
    const tutorEntry = submission.status === 'done' ? submission.type === 'write' ? submission.entry : submission.answer : undefined;
    const tutorRecord = tutorEntry === undefined ? undefined : await this.piStore.entry(conversation.id, tutorEntry, BACKGROUND_CONTEXT);
    const text = transcriptText(tutorRecord?.entry, 'tutor');
    if (tutorEntry === undefined || !text.trim()) {
      if (submission.type === 'input' && submission.entry !== undefined) {
        // An unanswered input remains in the immutable history but should not be replayed to the model on retry.
        await this.discardLessonInput(conversation, id, submission.entry, tutorEntry);
      }
      this.fail(id, submission.reason === 'model_error' || submission.reason === 'no_model' ? PROVIDER_FAILURE : RESPONSE_FAILURE);
      return true;
    }
    const learner = learnerMessage(input);
    const learnerEntry = learner ? (submission.type === 'input' ? submission.entry! : tutorEntry) : null;
    this.projectTurn(topic, skill, id, tutorEntry, learnerEntry, text, learner,
      legacyTurn ? legacy?.level : undefined, legacyTurn?.card);
    return !learner;
  }

  private missedConcepts(topicId: string, skillId: string, saved: string): Concept[] {
    const questions = JSON.parse(saved) as SavedQuestion[];
    return this.missedIndices(topicId, skillId, questions).map(index => concept(questions[index]));
  }

  private async discardLessonInput(conversation: Conversation, id: string, entry: EntryId, answer: EntryId | undefined): Promise<void> {
    await conversation.submit({ type: 'write', requestId: `${id}:discard`, entry: {
      kind: 'sneakstudy.discarded-input',
      edits: answer === undefined ? [{ target: entry, action: 'omit' }]
        : [{ target: entry, action: 'omit' }, { target: answer, action: 'omit' }],
    } }, BACKGROUND_CONTEXT);
  }

  private fail(id: string, error: string): void {
    this.storage.sql.exec("UPDATE tutor_operations SET status = 'failed', error = ? WHERE id = ? AND status = 'pending'", error, id);
    this.lessonChanged(id);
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

  private projectTurn(
    topic: Topic, skill: SkillRow, id: string, tutorEntry: EntryId, learnerEntry: EntryId | null, text: string,
    learner: Message | undefined, legacyLevel: SkillLevel | undefined, legacyCard: Reply['card'] | undefined,
  ): void {
    const sql = this.storage.sql;
    const skillId = skill.id;
    this.storage.transactionSync(() => {
      if (this.operation(id)?.status !== 'pending') return;
      const index = (sourceId: string, text: string) => this.hooks.indexLesson({
        topicId: topic.id, skillId, sourceId, title: `${topic.name} / ${skill.name}`, text,
      });
      if (learner) index(learner.id, learner.text);
      const tutorId = `${id}:tutor`;
      index(tutorId, text);
      if (legacyCard) {
        const { prompt, answer } = legacyCard;
        const saved = this.hooks.saveCard({ topicId: topic.id, topicName: topic.name, skillId, sourceId: tutorId, prompt, answer });
        sql.exec('INSERT OR IGNORE INTO tutor_saved (skill_id, id, prompt) VALUES (?, ?, ?)', skillId, saved.id, saved.prompt);
      }
      sql.exec('UPDATE tutor_skills SET level = COALESCE(?, level), lesson_started = 1, placement_left = 0 WHERE id = ?',
        legacyLevel ?? null, skillId);
      sql.exec("UPDATE tutor_operations SET status = 'done', tutor_entry = ?, learner_entry = ?, dream_pending = ? WHERE id = ?",
        tutorEntry, learnerEntry, Number(Boolean(learner)), id);
    });
    this.lessonChanged(id);
  }

}
