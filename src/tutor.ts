import type { DurableObject } from 'cloudflare:workers';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { createRegistry, Harness, type ConversationId, type Storage } from '@earendil-works/pi-durable';
import { PiHarness } from 'agents/harness/pi';
import { Lifecycle, LifecycleCapability, type LifecycleJobContext } from 'agents/lifecycle';
import { TUTOR_MODEL } from './model';
import type { Diagnostic, DiagnosticInput, DiagnosticProgress, Job, Lesson, Message, Skill, SkillLevel, Topic, TopicDetail, TurnInput } from './shared';
import { DIAGNOSTIC_OPTIONS, DIAGNOSTIC_QUESTIONS, tutorArtifacts, tutorOutput, tutorTools,
  type DiagnosticQuestion, type Reply,
} from './tutor-artifacts';
import {
  DIAGNOSTIC_INSTRUCTIONS, LESSON_INSTRUCTIONS, PLANNING_INSTRUCTIONS, PREPARATION_INSTRUCTIONS,
  lessonPrompt, normalize, validateDiagnostic, validateOpenings, validatePlan, validateReply, type Concept,
} from './tutor-prompts';

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const JOB_PREFIX = 'sneakstudy-tutor:';
const PROVIDER_FAILURE = 'The tutor couldn’t finish. Check your OpenRouter credits or reconnect in Settings, then try again.';
const RESPONSE_FAILURE = 'The tutor’s reply wasn’t usable. Please try again.';
const JOB_FAILURE = 'The tutor couldn’t finish. Please try again.';
const THINKING_LEVEL = 'minimal';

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

const STARTED = 's.placement_left = 0 AND EXISTS (SELECT 1 FROM tutor_messages WHERE skill_id = s.id)';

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
    storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS tutor_operations_lane ON tutor_operations(topic_id, skill_id, lane, seq DESC);
      CREATE INDEX IF NOT EXISTS tutor_operations_pending ON tutor_operations(seq) WHERE status = 'pending';
    `);

    this.pi = new PiHarness({
      defaults: { model: TUTOR_MODEL, thinkingLevel: THINKING_LEVEL },
      harness: async ({ storage: piStore, context, instrument }) => {
        const models = createModels();
        models.setProvider(createProvider({
          id: TUTOR_MODEL.provider,
          baseUrl: TUTOR_MODEL.baseUrl,
          models: [TUTOR_MODEL],
          api: openAICompletionsApi(),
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
    const preparation = this.latest(topic_id, skill_id, 'preparation');
    if (preparation?.status !== 'done') return false;
    const placement = this.placement(skill_id);
    if (placement?.answered !== DIAGNOSTIC_QUESTIONS) return false;
    const { session } = this.storage.sql.exec<{ session: string }>(
      'SELECT session FROM tutor_preparations WHERE operation_id = ?', preparation.id).one();
    const firstMiss = this.missedIndices(topic_id, skill_id, JSON.parse(placement.questions) as SavedQuestion[])[0];
    // Historical quiz rows can lack the original individual choices.
    if (firstMiss === undefined) return false;
    const pi = await this.pi.pi();
    const state = await pi.snapshot(tutorOutput, Number(session) as ConversationId, BACKGROUND_CONTEXT);
    if (state?.operationId !== preparation.id || state.artifact?.kind !== 'preparation') return false;
    const opening = validateOpenings(state.artifact.value.openings)?.[firstMiss];
    if (!opening) return false;
    // Snapshot reads can yield to another request that starts the lesson.
    if (this.admission(operation)) return true;
    const reply = { ...opening, assessment: null, card: null };
    this.finishTurn(this.topic(topic_id), this.skill(topic_id, skill_id), turn, reply, { operation, preparation: preparation.id });
    return true;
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

  private lesson(topicId: string, skillId: string): Lesson {
    const skill = this.skill(topicId, skillId);
    const turn = this.latest(topicId, skillId, 'lesson');
    const messages = this.storage.sql.exec<Row<Message>>('SELECT id, role, text FROM tutor_messages WHERE skill_id = ? ORDER BY seq', skillId).toArray();
    // Project only the latest uncommitted answer, so retrying a failed turn adds no duplicate.
    if (turn?.input && turn.status !== 'done') {
      const learner = learnerMessage(JSON.parse(turn.input));
      if (learner) messages.push(learner);
    }
    const saved = this.storage.sql.exec<SavedCard>('SELECT id, prompt FROM tutor_saved WHERE skill_id = ? ORDER BY seq', skillId).toArray();
    const started = Boolean(skill.started);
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
    const question = input?.kind === 'start' ? null : skill?.question ?? null;
    if (!submission) {
      if (existingSession !== undefined) {
        // New submissions use the configured model while retaining the transcript.
        const conversation = await this.pi.conversation(sessionId);
        await conversation.configure({
          model: { provider: TUTOR_MODEL.provider, modelId: TUTOR_MODEL.id },
          thinkingLevel: THINKING_LEVEL,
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
        : skill && input ? this.teachingPrompt(topic, skill, input, question)
          : JSON.stringify(skill ? { topic: topic.name, skill: skill.name } : { topic: topic.name });
      await session.submit(prompt, { operationId: id, entry: { kind: 'sneakstudy.input' } });
      return false;
    }
    if (submission.status === 'queued' || submission.status === 'placed') return false;
    const state = await pi.snapshot(tutorOutput, conversationId, BACKGROUND_CONTEXT);
    const artifact = state?.operationId === id ? state.artifact : null;
    if (!artifact || artifact.kind !== lane) {
      this.fail(id, submission.reason === 'model_error' || submission.reason === 'no_model' ? PROVIDER_FAILURE : RESPONSE_FAILURE);
    } else if (artifact.kind === 'diagnostic') {
      const questions = validateDiagnostic(artifact.value.questions);
      if (questions) this.finishDiagnostic(skill!.id, id, questions);
      else this.fail(id, RESPONSE_FAILURE);
    } else if (artifact.kind === 'preparation') {
      if (validateOpenings(artifact.value.openings)) this.complete(id);
      else this.fail(id, RESPONSE_FAILURE);
    } else if (artifact.kind === 'lesson' && skill && input) {
      const reply = validateReply(artifact.value, input, question);
      if (reply) this.finishTurn(topic, skill, input, reply);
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

  private teachingPrompt(topic: Topic, skill: SkillRow, input: TurnInput, question: string | null): string {
    const publishedOpener = skill.question_id === null ? undefined : this.storage.sql.exec<{ text: string }>(
      'SELECT m.text FROM tutor_preparations p JOIN tutor_messages m ON m.id = p.published_message_id WHERE m.id = ?',
      skill.question_id).toArray()[0]?.text;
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
        sql.exec('INSERT INTO tutor_skills (id, topic_id, name, position) VALUES (?, ?, ?, ?)', skillId, topicId, name, position);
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

  private finishTurn(
    topic: Topic, skill: SkillRow, input: TurnInput, reply: Reply, warm?: { operation: NewOperation; preparation: string },
  ): void {
    const sql = this.storage.sql;
    const tutorText = reply.text && reply.question ? `${reply.text}\n\n${reply.question}` : reply.question ?? reply.text;
    const tutor: Message = { id: `${input.id}:tutor`, role: 'tutor', text: tutorText };
    const learner = learnerMessage(input);
    this.storage.transactionSync(() => {
      if (warm) this.insertOperation(warm.operation);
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
        level, next.question, next.id, warm ? 1 : next.assisted, skill.id);
      if (warm) sql.exec('UPDATE tutor_preparations SET published_message_id = ? WHERE operation_id = ?', tutor.id, warm.preparation);
      this.complete(input.id);
    });
  }

  private writeMessage(topic: Topic, skill: SkillRow, message: Message): void {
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
