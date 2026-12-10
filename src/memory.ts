import { createEmptyCard, fsrs, Rating as FsrsRating, type CardInput } from 'ts-fsrs';
import { ApiError } from './http';
import type { RatingInput, ReviewCard, SearchHit } from './shared';

const scheduler = fsrs();
const grades = { again: FsrsRating.Again, hard: FsrsRating.Hard, good: FsrsRating.Good } as const;
const schedulerVersion = 'ts-fsrs@5.4.1';

const cardColumns = `id, topic_id AS topicId, topic_name AS topicName, skill_id AS skillId,
  source_id AS sourceId, prompt, answer, revision`;

type NewCard = Omit<ReviewCard, 'id' | 'revision'>;
type LessonSource = { topicId: string; skillId: string; sourceId: string; title: string; text: string };
type SqlRow<T> = { [Key in keyof T]: T[Key] };
type SearchDoc = LessonSource & { id: string; kind: SearchHit['kind'] };

export class Memory {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS app_card (
        id TEXT PRIMARY KEY,
        topic_id TEXT NOT NULL,
        topic_name TEXT NOT NULL,
        skill_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        answer TEXT NOT NULL,
        normalized_prompt TEXT NOT NULL,
        schedule TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        flagged_at INTEGER,
        UNIQUE(topic_id, skill_id, normalized_prompt)
      );
      CREATE INDEX IF NOT EXISTS app_due ON app_card(due_at, id) WHERE flagged_at IS NULL;
      CREATE INDEX IF NOT EXISTS app_topic_due ON app_card(topic_id, due_at, id) WHERE flagged_at IS NULL;
      CREATE TABLE IF NOT EXISTS app_review_attempt (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES app_card(id),
        revision INTEGER NOT NULL,
        rating TEXT NOT NULL,
        reviewed_at INTEGER NOT NULL,
        scheduler TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_search_doc (
        rowid INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        topic_id TEXT NOT NULL,
        skill_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        UNIQUE(kind, doc_id)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS app_search_fts USING fts5(title, body);
    `);
  }

  saveCard(input: NewCard) {
    const prompt = input.prompt.trim();
    const answer = input.answer.trim();
    if (!prompt || !answer || prompt.length > 360 || answer.length > 720) {
      throw new Error('Review prompt or answer exceeds the content limits.');
    }
    const normalized = prompt.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu, ' ').trim();
    return this.storage.transactionSync(() => {
      const existing = this.sql.exec<{ id: string; prompt: string }>(`
        SELECT id, prompt FROM app_card WHERE topic_id = ? AND skill_id = ? AND normalized_prompt = ?
      `, input.topicId, input.skillId, normalized).toArray()[0];
      if (existing) return existing;

      const id = crypto.randomUUID();
      const now = Date.now();
      this.sql.exec(`
        INSERT INTO app_card (id, topic_id, topic_name, skill_id, source_id, prompt, answer, normalized_prompt, schedule, due_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, id, input.topicId, input.topicName, input.skillId, input.sourceId, prompt, answer, normalized, JSON.stringify(createEmptyCard(now)), now);
      this.upsertSearch({ ...input, id, kind: 'review', title: prompt, text: answer });
      return { id, prompt };
    });
  }

  dueCount() {
    return this.sql.exec<{ count: number }>(
      'SELECT count(*) AS count FROM app_card WHERE flagged_at IS NULL AND due_at <= ?', Date.now(),
    ).one().count;
  }

  due(topicId: string | null): ReviewCard[] {
    return this.sql.exec<SqlRow<ReviewCard>>(`
      SELECT ${cardColumns} FROM app_card
      WHERE flagged_at IS NULL AND due_at <= ? ${topicId ? 'AND topic_id = ?' : ''}
      ORDER BY due_at, id LIMIT 5
    `, Date.now(), ...(topicId ? [topicId] : [])).toArray();
  }

  rate(input: RatingInput) {
    this.storage.transactionSync(() => {
      const saved = this.sql.exec<{ card_id: string; revision: number; rating: string }>(
        'SELECT card_id, revision, rating FROM app_review_attempt WHERE id = ?', input.id,
      ).toArray()[0];
      if (saved) {
        if (saved.card_id !== input.cardId || saved.revision !== input.revision || saved.rating !== input.rating) {
          throw new ApiError(409, 'This rating ID has already been used.');
        }
        return;
      }

      const current = this.sql.exec<{ schedule: string; revision: number; flagged_at: number | null }>(
        'SELECT schedule, revision, flagged_at FROM app_card WHERE id = ?', input.cardId,
      ).toArray()[0];
      if (!current || current.flagged_at !== null || current.revision !== input.revision) {
        throw new ApiError(409, 'This review card changed. Refresh to get the current queue.');
      }

      const now = new Date();
      const { card } = scheduler.next(JSON.parse(current.schedule) as CardInput, now, grades[input.rating]);
      this.sql.exec('UPDATE app_card SET schedule = ?, due_at = ?, revision = revision + 1 WHERE id = ?',
        JSON.stringify(card), card.due.getTime(), input.cardId);
      this.sql.exec('INSERT INTO app_review_attempt VALUES (?, ?, ?, ?, ?, ?)',
        input.id, input.cardId, input.revision, input.rating, now.getTime(), schedulerVersion);
    });
  }

  flag(cardId: string) {
    this.sql.exec('UPDATE app_card SET flagged_at = ? WHERE id = ? AND flagged_at IS NULL', Date.now(), cardId);
  }

  indexLesson(source: LessonSource) {
    this.storage.transactionSync(() => this.upsertSearch({ ...source, id: `${source.topicId}:${source.skillId}:${source.sourceId}`, kind: 'lesson' }));
  }

  private upsertSearch({ kind, id, topicId, skillId, sourceId, title, text }: SearchDoc) {
    const doc = this.sql.exec<{ rowid: number }>(`
      INSERT INTO app_search_doc (kind, doc_id, topic_id, skill_id, source_id, title, body)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(kind, doc_id) DO UPDATE SET title = excluded.title, body = excluded.body
      WHERE title <> excluded.title OR body <> excluded.body
      RETURNING rowid
    `, kind, id, topicId, skillId, sourceId, title, text).toArray()[0];
    if (!doc) return;
    this.sql.exec('DELETE FROM app_search_fts WHERE rowid = ?', doc.rowid);
    this.sql.exec('INSERT INTO app_search_fts (rowid, title, body) VALUES (?, ?, ?)', doc.rowid, title, text);
  }

  search(query: string): SearchHit[] {
    const tokens = query.match(/[\p{L}\p{N}\p{M}]+/gu)?.slice(0, 8);
    if (!tokens?.length) return [];
    return this.sql.exec<SqlRow<SearchHit>>(`
      SELECT d.doc_id AS id, d.kind, d.topic_id AS topicId, d.skill_id AS skillId,
        d.source_id AS sourceId, d.title, snippet(app_search_fts, 1, '', '', ' … ', 16) AS excerpt
      FROM app_search_fts JOIN app_search_doc d ON d.rowid = app_search_fts.rowid
      WHERE app_search_fts MATCH ?
      ORDER BY bm25(app_search_fts, 4.0, 1.0), d.rowid DESC LIMIT 24
    `, tokens.map((token) => `"${token}"*`).join(' AND ')).toArray();
  }
}
