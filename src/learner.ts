import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import { Dreamer } from './dream';
import type { DreamParams } from './dream-contract';
import { ApiError, json, readJson } from './http';
import { Memory } from './memory';
import { ProviderCredential } from './provider';
import type { Home } from './shared';
import { Tutor, TutorError } from './tutor';

export interface Env {
  LEARNER: DurableObjectNamespace<Learner>;
  ASSETS: Fetcher;
  DREAM: Workflow<DreamParams>;
  DREAM_IDLE_MS?: string;
  ACCESS_ISSUER?: string;
  ACCESS_AUDIENCE?: string;
  ACCESS_EMAIL?: string;
  CREDENTIAL_KEY?: string;
}

const id = z.uuid();
const topicBody = z.object({ id, name: z.string().trim().min(2).max(80) });
const planBody = z.object({ id });
const turnBody = z.discriminatedUnion('kind', [
  z.strictObject({ id, kind: z.literal('start') }),
  z.object({ id, kind: z.literal('answer'), text: z.string().trim().min(1).max(3000) }),
  z.object({ id, kind: z.enum(['hint', 'tell']) }),
]);
const diagnosticBody = z.discriminatedUnion('kind', [
  z.object({ id, kind: z.literal('prepare') }),
  z.object({ id, kind: z.literal('choice'), questionId: id, option: z.int().min(0).max(3) }),
]);
const ratingBody = z.object({ id, cardId: id, revision: z.int().nonnegative(), rating: z.enum(['again', 'hard', 'good']) });
const providerBody = z.object({ back: z.string().max(512).optional() });

export class Learner extends DurableObject<Env> {
  private readonly memory = new Memory(this.ctx.storage);
  private readonly credential = new ProviderCredential(this.ctx.storage, this.env.CREDENTIAL_KEY, this.ctx.id.toString());
  private readonly tutor = new Tutor(this, this.ctx.storage, {
    getKey: () => this.credential.get(),
    saveCard: (input) => this.memory.saveCard(input),
    indexLesson: (source) => this.memory.indexLesson(source),
    queueDream: async input => {
      const params = { ...input, learnerId: this.ctx.id.toString() };
      try {
        await this.env.DREAM.create({ id: input.operationId, params });
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('(instance.already_exists)')) throw error;
      }
    },
  });
  private readonly dreamer = new Dreamer(this.ctx.storage, this.tutor.pi, input => this.memory.saveCard(input));

  async dream(params: DreamParams) {
    const replay = await this.dreamer.resume(params);
    if (replay) return replay;
    if (!await this.credential.connected()) return { status: 'skipped' as const };
    const source = await this.tutor.dreamSource(params.topicId, params.skillId, params.operationId);
    return source ? this.dreamer.run(params, source) : { status: 'skipped' as const };
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method;
    const parts = url.pathname.split('/').slice(2);
    const [resource, resourceId, action, itemId] = parts;
    const top = parts.length === 1;
    try {
      if (top && resource === 'home' && method === 'GET') {
        return json({
          account: this.ctx.id.toString(),
          topics: this.tutor.listTopics(),
          dueCount: this.memory.dueCount(),
          connected: await this.credential.connected(),
        } satisfies Home);
      }
      if (resource === 'provider') {
        if (parts.length === 2 && resourceId === 'authorize' && method === 'POST') {
          const { back } = await readJson(request, providerBody);
          return await this.credential.authorize(request, back);
        }
        if (parts.length === 2 && resourceId === 'callback' && method === 'GET') {
          return await this.credential.callback(request);
        }
        if (top && method === 'DELETE') {
          await this.credential.disconnect();
          return json({ ok: true });
        }
      }
      if (resource === 'topics') {
        if (top && method === 'POST') {
          const { name, id } = await readJson(request, topicBody);
          return json(await this.tutor.createTopic(name, id), 201);
        }
        if (parts.length === 2 && method === 'GET') {
          return json(await this.dreamer.decorateTopic(await this.tutor.getTopic(resourceId)));
        }
        if (parts.length === 3 && action === 'plan' && method === 'POST') {
          const input = await readJson(request, planBody);
          return json(await this.dreamer.decorateTopic(await this.tutor.plan(resourceId, input.id)));
        }
        if (parts.length === 4 && action === 'skills') {
          if (method === 'GET') return json(await this.tutor.getLesson(resourceId, itemId));
          if (method === 'POST') return json(await this.tutor.turn(resourceId, itemId, await readJson(request, turnBody)));
        }
        if (parts.length === 5 && action === 'skills' && parts[4] === 'stream' && method === 'GET') {
          return await this.tutor.streamLesson(resourceId, itemId, url.searchParams.get('operationId') ?? '', request.signal);
        }
        if (parts.length === 5 && action === 'skills' && parts[4] === 'diagnostic') {
          if (method === 'GET') return json(await this.tutor.getDiagnostic(resourceId, itemId));
          if (method === 'POST') return json(await this.tutor.diagnostic(resourceId, itemId, await readJson(request, diagnosticBody)));
        }
      }
      if (resource === 'review') {
        if (top && method === 'GET') return json(this.memory.due(url.searchParams.get('topicId')));
        if (top && method === 'POST') {
          this.memory.rate(await readJson(request, ratingBody));
          return json({ ok: true });
        }
        if (parts.length === 3 && action === 'flag' && method === 'POST') {
          this.memory.flag(resourceId);
          return json({ ok: true });
        }
      }
      if (top && resource === 'search' && method === 'GET') {
        return json(this.memory.search(url.searchParams.get('q')?.trim().slice(0, 180) ?? ''));
      }
      return json({ error: 'Not found.' }, 404);
    } catch (error) {
      if (error instanceof ApiError || error instanceof TutorError) return json({ error: error.message }, error.status);
      console.error('Sneakstudy learner request failed:', error instanceof Error ? error.name : 'unknown');
      return json({ error: 'Something went wrong. Try again.' }, 500);
    }
  }
}
