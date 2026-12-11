import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Miniflare, Response } from 'miniflare';

const origin = 'http://localhost:8787';
const issuer = 'https://test.cloudflareaccess.com';
const audience = 'a'.repeat(64);
const email = 'owner@example.com';
const keyID = 'pilot-test';
const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
const jwks = { keys: [{ ...await exportJWK(publicKey), kid: keyID, alg: 'RS256' }] };
const jwtHeader = 'cf-access-jwt-assertion';

function sign({ address = email, aud = audience, iss = issuer, expires = '1h' } = {}) {
  return new SignJWT({ email: address, type: 'app' })
    .setProtectedHeader({ alg: 'RS256', kid: keyID })
    .setSubject('test-user')
    .setIssuer(iss)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime(expires)
    .sign(privateKey);
}

const allowedJWT = await sign();
const rejectedJWT = await sign({ address: 'other@example.com' });
const providerKey = `sk-or-v1-${'c'.repeat(64)}`;
const model = 'openai/gpt-4.1-mini';

async function openPilot(t, outboundService, configured = true) {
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
          ...(configured ? {
            ACCESS_ISSUER: { type: 'text', value: issuer },
            ACCESS_AUDIENCE: { type: 'text', value: audience },
            ACCESS_EMAIL: { type: 'text', value: email },
          } : {}),
          CREDENTIAL_KEY: { type: 'text', value: 'd'.repeat(64) },
        },
      },
      dev: { outboundService: { type: 'fetcher', handler(request) {
        if (request.url === `${issuer}/cdn-cgi/access/certs`) return Response.json(jwks);
        return outboundService(request);
      } } },
    }],
  });
  t.after(() => worker.dispose());
  await worker.ready;
  return worker;
}

function browser(worker, jwt = allowedJWT) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async request(path, { method = 'GET', body, headers = {}, status = 200 } = {}) {
      const response = await worker.dispatchFetch(`${origin}/api${path}`, {
        method,
        headers: {
          origin,
          [jwtHeader]: jwt,
          ...(cookie ? { cookie } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
      });
      const data = response.status === 303 ? { redirect: response.headers.get('location') } : await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
      const next = response.headers.get('set-cookie');
      if (next) {
        assert.match(next, /HttpOnly/i);
        assert.match(next, /SameSite=Lax/i);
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

function openRouter(responses, exchange = () => Response.json({ key: providerKey })) {
  return async (request) => {
    const url = new URL(request.url);
    assert.equal(url.origin, 'https://openrouter.ai');
    if (url.pathname === '/api/v1/auth/keys') {
      assert.equal(request.method, 'POST');
      return exchange(await request.json());
    }
    assert.equal(request.headers.get('authorization'), `Bearer ${providerKey}`);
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

test('only the allowed email can use the API with an authentic, current Access token', async (t) => {
  const worker = await openPilot(t, () => { throw new Error('Unexpected provider call'); });
  const client = browser(worker);
  const stranger = browser(worker, rejectedJWT);
  await browser(worker, '').request('/home', { headers: { 'cf-access-authenticated-user-email': email }, status: 401 });
  await stranger.request('/home', { status: 403 });
  await browser(worker, await sign({ address: 'owner+alias@example.com' })).request('/home', { status: 403 });
  await browser(worker, await sign({ aud: 'another-app' })).request('/home', { status: 403 });
  await browser(worker, await sign({ iss: 'https://another.cloudflareaccess.com' })).request('/home', { status: 403 });
  await browser(worker, await sign({ expires: 1 })).request('/home', { status: 403 });
  const [header, payload, signature] = allowedJWT.split('.');
  const tampered = `${header}.${payload}.${signature[0] === 'z' ? 'y' : 'z'}${signature.slice(1)}`;
  await browser(worker, tampered).request('/home', { status: 403 });
  const topic = { id: crypto.randomUUID(), name: 'Operating systems' };
  await client.request('/topics', { method: 'POST', body: topic, headers: { origin: 'https://other.example' }, status: 403 });
  await client.request('/login', { method: 'POST', body: { invite: 'old-invite' }, status: 404 });
  await client.request('/topics', { method: 'POST', body: topic, status: 400 });
  assert.deepEqual((await client.request('/home')).topics, []);
  await stranger.request(`/topics/${topic.id}`, { status: 403 });
});

test('an unconfigured deployment does not open the learner API', async (t) => {
  const worker = await openPilot(t, () => { throw new Error('Unexpected provider call'); }, false);
  await browser(worker).request('/home', { status: 503 });
});

async function beginOAuth(client, back) {
  const { url } = await client.request('/provider/authorize', { method: 'POST', body: { back } });
  return new URL(url);
}

function callbackPath(auth, code, state = auth.searchParams.get('state')) {
  const callback = new URL(auth.searchParams.get('callback_url'));
  if (code !== null) callback.searchParams.set('code', code);
  if (state !== null) callback.searchParams.set('state', state);
  return `${callback.pathname.slice('/api'.length)}${callback.search}`;
}

async function connectFixture(client) {
  const auth = await beginOAuth(client);
  assert.match((await client.request(callbackPath(auth, 'accepted'), { status: 303 })).redirect, /connection=connected/);
}

test('OpenRouter exchanges only a matching PKCE callback and rejects replays and cancelled connections', async (t) => {
  let auth;
  let calls = 0;
  const worker = await openPilot(t, openRouter([], (body) => {
    calls++;
    assert.equal(body.code_challenge_method, 'S256');
    assert.match(body.code_verifier, /^[A-Za-z0-9_-]{43,128}$/);
    assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), auth.searchParams.get('code_challenge'));
    assert.equal(auth.href.includes(body.code_verifier), false);
    if (body.code === 'rejected') return Response.json({ error: 'upstream refused' }, { status: 400 });
    assert.equal(body.code, 'accepted');
    return Response.json({ key: providerKey });
  }));
  const client = browser(worker);
  await client.request('/provider/authorize', { method: 'POST', body: { back: 'https://other.example' }, status: 400 });
  auth = await beginOAuth(client, '#/topics');
  assert.equal(`${auth.origin}${auth.pathname}`, 'https://openrouter.ai/auth');
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(new URL(auth.searchParams.get('callback_url')).pathname, '/api/provider/callback');
  const valid = callbackPath(auth, 'accepted');
  const cookie = client.cookie;
  assert.match((await browser(worker).request(valid, { status: 303 })).redirect, /connection=failed/);
  assert.match((await client.request(callbackPath(auth, 'accepted', 'different-state'), { status: 303 })).redirect, /connection=failed/);
  assert.equal(calls, 0);
  const connected = await client.request(valid, { status: 303 });
  assert.match(connected.redirect, /connection=connected/);
  assert.match(connected.redirect, /back=%23%2Ftopics/);
  assert.equal(connected.redirect.includes(providerKey), false);
  assert.equal((await client.request('/home')).connected, true);
  assert.match((await client.request(valid, { status: 303, headers: { cookie } })).redirect, /connection=failed/);
  assert.equal(calls, 1);

  auth = await beginOAuth(client);
  assert.match((await client.request(callbackPath(auth, 'rejected'), { status: 303 })).redirect, /connection=failed/);
  assert.equal((await client.request('/home')).connected, true);
  auth = await beginOAuth(client);
  assert.match((await client.request(callbackPath(auth, null, null), { status: 303 })).redirect, /connection=cancelled/);
  assert.equal(calls, 2);
});

test('disconnect wins against an in-flight OpenRouter callback', async (t) => {
  const sent = Promise.withResolvers();
  const release = Promise.withResolvers();
  const worker = await openPilot(t, openRouter([], async () => {
    sent.resolve();
    await release.promise;
    return Response.json({ key: providerKey });
  }));
  const client = browser(worker);
  const auth = await beginOAuth(client);
  const pending = client.request(callbackPath(auth, 'in-flight'), { status: 303 });
  try {
    await Promise.race([sent.promise, delay(2000, undefined, { ref: false }).then(() => assert.fail('Code exchange did not start'))]);
    await client.request('/provider', { method: 'DELETE' });
  } finally {
    release.resolve();
  }
  assert.match((await pending).redirect, /connection=failed/);
  assert.equal((await client.request('/home')).connected, false);
});

test('topic creation starts its map without a view and placement advances through saved choices', async (t) => {
  const questions = [
    { question: 'Which resource does virtual memory give each process a private view of?', options: ['Address space', 'CPU time slice', 'Disk queue', 'Network port'], correct: 0 },
    { question: 'What translates a virtual page number into a physical frame?', options: ['A run queue', 'A page table', 'A stack frame', 'A file handle'], correct: 1 },
    { question: 'What happens when a process writes to a still-shared copy-on-write page?', options: ['The parent is restarted', 'Both mappings immediately change', 'The writer gets a private page', 'The write accesses the filesystem'], correct: 2 },
  ];
  const replies = [
    { skills: ['Virtual memory', 'Scheduling'] },
    { questions },
    { text: 'Ready to put virtual memory into practice?', question: 'Why can two processes use the same virtual address?', assessment: null, card: null },
  ];
  const planStarted = Promise.withResolvers();
  const upstream = openRouter(replies);
  let modelCalls = 0;
  const worker = await openPilot(t, (request) => {
    if (new URL(request.url).pathname === '/api/v1/chat/completions' && ++modelCalls === 1) planStarted.resolve();
    return upstream(request);
  });
  const client = browser(worker);
  await connectFixture(client);
  const create = { id: crypto.randomUUID(), name: 'Operating systems' };
  const topic = await client.request('/topics', { method: 'POST', body: create, status: 201 });
  await Promise.race([planStarted.promise, delay(4000, undefined, { ref: false }).then(() => assert.fail('Topic generation did not start until opening the topic'))]);
  assert.deepEqual(await client.request('/topics', { method: 'POST', body: create, status: 201 }), topic);
  await client.request('/topics', { method: 'POST', body: { ...create, name: 'Probability' }, status: 409 });
  assert.deepEqual((await client.request('/home')).topics, [topic]);
  const topicPath = `/topics/${topic.id}`;
  const plan = await completed(client, topicPath, 'plan', await client.request(topicPath));
  assert.deepEqual(plan.skills.map((skill) => skill.name), ['Virtual memory', 'Scheduling']);
  const lessonPath = `${topicPath}/skills/${plan.skills[0].id}`;
  const start = { id: crypto.randomUUID(), kind: 'start', placement: true };
  const first = (await completed(client, lessonPath, 'turn', await client.request(lessonPath, { method: 'POST', body: start }))).placement;
  assert.equal(first.status, 'active');
  assert.equal(first.number, 1);
  assert.equal(first.total, 3);
  assert.equal(first.question.options.length, 4);
  assert.equal('correct' in first.question, false);
  assert.equal('correct' in first, false);
  for (const input of [{ kind: 'answer', text: 'Test' }, { kind: 'hint' }, { kind: 'tell' }]) {
    await client.request(lessonPath, { method: 'POST', body: { id: crypto.randomUUID(), ...input }, status: 409 });
  }
  for (const kind of ['easier', 'harder']) {
    await client.request(lessonPath, { method: 'POST', body: { id: crypto.randomUUID(), kind }, status: 400 });
  }

  const choice = (question, label) => {
    const option = question.options.indexOf(label);
    assert.ok(option >= 0, `Missing choice: ${label}`);
    return { id: crypto.randomUUID(), kind: 'choice', questionId: question.id, option };
  };
  await client.request('/provider', { method: 'DELETE' });
  const answer = choice(first.question, 'Address space');
  const next = (await client.request(lessonPath, { method: 'POST', body: answer })).placement;
  assert.equal(next.number, 2);
  await worker.unsafeEvictDurableObject('sneakstudy-test', 'Learner', { name: 'camden' });
  assert.deepEqual((await client.request(lessonPath)).placement, next);
  assert.deepEqual((await client.request(lessonPath, { method: 'POST', body: answer })).placement, next);
  await client.request(lessonPath, { method: 'POST', body: { ...answer, id: crypto.randomUUID() }, status: 409 });
  const last = (await client.request(lessonPath, { method: 'POST', body: choice(next.question, 'A run queue') })).placement;
  assert.equal(last.number, 3);
  const summary = await client.request(lessonPath, { method: 'POST', body: choice(last.question, 'The writer gets a private page') });
  assert.deepEqual(summary.placement, { status: 'complete', correct: 2, total: 3 });
  assert.equal(summary.started, false);
  assert.equal(modelCalls, 2, 'Choices do not wait for a tutor turn');
  assert.equal((await client.request(topicPath)).skills[0].level, 'Unassessed');
  await connectFixture(client);
  const practiceStart = { id: crypto.randomUUID(), kind: 'start', placement: false };
  const practice = await completed(client, lessonPath, 'turn', await client.request(lessonPath, { method: 'POST', body: practiceStart }));
  assert.equal(practice.started, true);
  assert.equal(practice.placement, null);
  assert.equal(practice.messages.at(-1).text, 'Why can two processes use the same virtual address?');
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
  const outsider = browser(worker, rejectedJWT);
  await connectFixture(client);
  const topic = await client.request('/topics', { method: 'POST', body: { id: crypto.randomUUID(), name: 'Operating systems' }, status: 201 });
  const topicPath = `/topics/${topic.id}`;
  const plan = await completed(client, topicPath, 'plan', await client.request(topicPath));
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
  await worker.unsafeEvictDurableObject('sneakstudy-test', 'Learner', { name: 'camden' });
  const resumed = await client.request(lessonPath);
  assert.equal(resumed.messages.at(-1).text.includes('second write'), true);
  const hits = await client.request('/search?q=copy-on-write');
  assert.ok(hits.some((hit) => hit.kind === 'lesson' && resumed.messages.some((message) => message.id === hit.sourceId && message.text.includes(reply))));
  assert.ok(hits.some((hit) => hit.kind === 'review' && hit.id === learned.saved[0].id));
  await outsider.request('/search?q=copy-on-write', { status: 403 });
  await outsider.request('/review', { status: 403 });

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
