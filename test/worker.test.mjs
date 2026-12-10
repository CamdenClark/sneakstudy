import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Miniflare, Response } from 'miniflare';

const origin = 'http://localhost:8787';
const owner = 'a'.repeat(64);
const other = 'b'.repeat(64);
const providerKey = `sk-or-v1-${'c'.repeat(64)}`;
const model = 'openai/gpt-4.1-mini';

async function openPilot(t, outboundService) {
  const worker = new Miniflare({
    workers: [{
      config: {
        name: 'sneakstudy-test',
        manifest: {
          mainModule: 'index.js',
          modules: { 'index.js': { type: 'esm', contents: await readFile('.wrangler/test-worker/index.js', 'utf8') } },
        },
        compatibilityDate: '2026-12-10',
        compatibilityFlags: ['nodejs_compat'],
        exports: { Learner: { type: 'durable-object', storage: 'sqlite' } },
        env: {
          LEARNER: { type: 'durable-object', worker: 'sneakstudy-test', exportName: 'Learner' },
          PILOT_INVITES: { type: 'text', value: JSON.stringify({ owner, other }) },
          CREDENTIAL_KEY: { type: 'text', value: 'd'.repeat(64) },
        },
      },
      dev: { outboundService: { type: 'fetcher', handler: outboundService } },
    }],
  });
  t.after(() => worker.dispose());
  await worker.ready;
  return worker;
}

function browser(worker) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async request(path, { method = 'GET', body, headers = {}, status = 200 } = {}) {
      const response = await worker.dispatchFetch(`${origin}/api${path}`, {
        method,
        headers: {
          origin,
          ...(cookie ? { cookie } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
      const next = response.headers.get('set-cookie');
      if (next) {
        assert.match(next, /HttpOnly; SameSite=Strict/);
        cookie = next.split(';', 1)[0];
      }
      return data;
    },
  };
}

async function completed(client, path, field, snapshot) {
  const deadline = Date.now() + 6000;
  while (snapshot[field]?.status === 'pending' && Date.now() < deadline) {
    await delay(40);
    snapshot = await client.request(path);
  }
  assert.equal(snapshot[field]?.status, 'done', JSON.stringify(snapshot));
  return snapshot;
}

function openRouter(responses) {
  return async (request) => {
    const url = new URL(request.url);
    assert.equal(url.origin, 'https://openrouter.ai');
    if (request.headers.get('authorization') !== `Bearer ${providerKey}`) return Response.json({}, { status: 401 });
    if (url.pathname === '/api/v1/key' && request.method === 'GET') return Response.json({ data: {} });
    assert.equal(url.pathname, '/api/v1/chat/completions');
    assert.equal(request.method, 'POST');
    const body = await request.json();
    assert.equal(body.model, model);
    assert.equal(body.stream, true);
    const next = responses.shift();
    assert.ok(next, 'unexpected provider call');
    const chunk = { id: 'chatcmpl-local', object: 'chat.completion.chunk', created: 1, model };
    const frames = [
      { ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: JSON.stringify(next) }, finish_reason: null }] },
      { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 } },
    ];
    return new Response(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
}

test('pilot sessions reject foreign origins, isolate accounts and revoke on logout', async (t) => {
  const worker = await openPilot(t, () => { throw new Error('Unexpected provider call'); });
  const alice = browser(worker);
  const bob = browser(worker);
  await alice.request('/home', { headers: { 'x-sneakstudy-session': owner }, status: 401 });
  await alice.request('/login', { method: 'POST', body: { invite: `owner.${other}` }, status: 401 });
  await alice.request('/login', { method: 'POST', body: { invite: `owner.${owner}` }, headers: { origin: 'https://other.example' }, status: 403 });
  await alice.request('/login', { method: 'POST', body: { invite: `owner.${owner}` } });
  await bob.request('/login', { method: 'POST', body: { invite: `other.${other}` } });
  const created = await alice.request('/topics', { method: 'POST', body: { name: 'Operating systems' }, status: 201 });
  assert.deepEqual((await alice.request('/home')).topics, [created]);
  assert.deepEqual((await bob.request('/home')).topics, []);
  await bob.request(`/topics/${created.id}`, { status: 404 });
  const prior = alice.cookie;
  await alice.request('/logout', { method: 'POST' });
  await alice.request('/home', { headers: { cookie: prior }, status: 401 });
});

test('learn, find the original explanation, and review after disconnecting the model', async (t) => {
  const reply = 'A write to a shared copy-on-write page faults. The kernel gives the writer a private page.';
  const learnerAnswer = 'The write traps so the child can use a private copy of the page.';
  const secondAnswer = 'The parent keeps the old bytes because the child writes its new page.';
  const responses = [
    { skills: ['Virtual memory', 'Scheduling'] },
    { text: '', question: 'What happens on a write to a copy-on-write page?', assessment: null, card: null },
    {
      text: reply, question: 'What does the parent process see after the write?',
      assessment: { grade: 'demonstrated', quote: learnerAnswer },
      card: { prompt: 'What happens on a write to a shared copy-on-write page?', answer: 'The kernel gives the writer a private page.' },
    },
    { text: 'Think about which process owns each physical page.', question: null, assessment: null, card: null },
    {
      text: 'The parent sees the old bytes. Its mapping did not change.', question: 'What does a second write by the child do?',
      assessment: { grade: 'demonstrated', quote: secondAnswer },
      card: { prompt: 'What does the parent see after a child writes to a copy-on-write page?', answer: 'The parent sees the old bytes.' },
    },
  ];
  const worker = await openPilot(t, openRouter(responses));
  const client = browser(worker);
  const outsider = browser(worker);
  await client.request('/login', { method: 'POST', body: { invite: `owner.${owner}` } });
  await outsider.request('/login', { method: 'POST', body: { invite: `other.${other}` } });
  await client.request('/provider', { method: 'PUT', body: { key: `sk-or-v1-${'e'.repeat(64)}` }, status: 400 });
  await client.request('/provider', { method: 'PUT', body: { key: providerKey } });
  const topic = await client.request('/topics', { method: 'POST', body: { name: 'Operating systems' }, status: 201 });
  const topicPath = `/topics/${topic.id}`;
  const planInput = { id: crypto.randomUUID() };
  const plan = await completed(client, topicPath, 'plan', await client.request(`${topicPath}/plan`, { method: 'POST', body: planInput }));
  assert.deepEqual(plan.skills.map((skill) => skill.name), ['Virtual memory', 'Scheduling']);
  const skill = plan.skills[0];
  const lessonPath = `${topicPath}/skills/${skill.id}`;
  const turn = async (body) => completed(client, lessonPath, 'turn', await client.request(lessonPath, { method: 'POST', body }));
  const start = await turn({ id: crypto.randomUUID(), kind: 'start', placement: false });
  assert.match(start.messages.at(-1).text, /write to a copy-on-write page\?/);

  const answer = { id: crypto.randomUUID(), kind: 'answer', text: learnerAnswer };
  const learned = await turn(answer);
  assert.match(learned.messages.at(-1).text, /private page/);
  assert.equal(learned.saved[0]?.prompt, 'What happens on a write to a shared copy-on-write page?');
  const duplicate = await turn(answer);
  assert.equal(duplicate.messages.filter((message) => message.text === learnerAnswer).length, 1);
  await turn({ id: crypto.randomUUID(), kind: 'hint' });
  await turn({ id: crypto.randomUUID(), kind: 'answer', text: secondAnswer });
  assert.equal((await client.request(topicPath)).skills[0].level, 'Practiced');

  await client.request('/provider', { method: 'DELETE' });
  await worker.unsafeEvictDurableObject('sneakstudy-test', 'Learner', { name: 'owner' });
  const resumed = await client.request(lessonPath);
  assert.equal(resumed.messages.at(-1).text.includes('second write'), true);
  const hits = await client.request('/search?q=copy-on-write');
  assert.ok(hits.some((hit) => hit.kind === 'lesson' && resumed.messages.some((message) => message.id === hit.sourceId && message.text.includes(reply))));
  assert.ok(hits.some((hit) => hit.kind === 'review' && hit.id === learned.saved[0].id));
  assert.deepEqual(await outsider.request('/search?q=copy-on-write'), []);
  assert.deepEqual(await outsider.request('/review'), []);

  const batch = await client.request(`/review?topicId=${topic.id}`);
  const card = batch.find((entry) => entry.id === learned.saved[0].id);
  const flagged = batch.find((entry) => entry.id !== card?.id);
  assert.equal(card?.answer, 'The kernel gives the writer a private page.');
  assert.ok(flagged);
  await client.request(`/review/${flagged.id}/flag`, { method: 'POST' });
  const rating = { id: crypto.randomUUID(), cardId: card.id, revision: card.revision, rating: 'good' };
  await client.request('/review', { method: 'POST', body: rating });
  await client.request('/review', { method: 'POST', body: rating });
  await client.request('/review', { method: 'POST', body: { ...rating, id: crypto.randomUUID() }, status: 409 });
  assert.deepEqual(await client.request('/review'), []);
  assert.equal((await client.request('/home')).connected, false);
});
