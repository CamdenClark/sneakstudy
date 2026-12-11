import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Miniflare, Response } from 'miniflare';
import { createEmptyCard } from 'ts-fsrs';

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
const model = 'google/gemini-4-neon';
const diagnostics = {
  'Virtual memory': [
    { question: 'Which resource does virtual memory give each process a private view of?', options: ['Address space', 'CPU time slice', 'Disk queue', 'Network port'], correct: 0 },
    { question: 'What translates a virtual page number into a physical frame?', options: ['A run queue', 'A page table', 'A stack frame', 'A file handle'], correct: 1 },
    { question: 'What happens when a process writes to a still-shared copy-on-write page?', options: ['The parent is restarted', 'Both mappings immediately change', 'The writer gets a private page', 'The write accesses the filesystem'], correct: 2 },
  ],
  Scheduling: [
    { question: 'Which queue holds runnable processes?', options: ['Run queue', 'Disk queue', 'Interrupt queue', 'Page table'], correct: 0 },
    { question: 'What makes round-robin preempt a running task?', options: ['A finished time slice', 'A cold cache', 'A short file', 'An empty disk'], correct: 0 },
    { question: 'What can happen when high-priority tasks always arrive before lower-priority ones?', options: ['Starvation', 'A memory leak', 'A page fault', 'A stack overflow'], correct: 0 },
  ],
};

async function openPilot(t, outboundService, configured = true, dreamIdleMs = '45000') {
  const worker = new Miniflare({
    unsafeInspectDurableObjects: true,
    workers: [{
      config: {
        name: 'sneakstudy-test',
        manifest: {
          mainModule: 'index.js',
          modules: { 'index.js': { type: 'esm', contents: await readFile('.wrangler/test-worker/index.js', 'utf8') } },
        },
        compatibilityDate: '2026-12-10',
        compatibilityFlags: ['nodejs_compat'],
        exports: {
          Learner: { type: 'durable-object', storage: 'sqlite' },
          DreamWorkflow: { type: 'workflow', name: 'sneakstudy-dream' },
        },
        env: {
          LEARNER: { type: 'durable-object', worker: 'sneakstudy-test', exportName: 'Learner' },
          DREAM: { type: 'workflow', name: 'sneakstudy-dream', worker: 'sneakstudy-test', exportName: 'DreamWorkflow' },
          DREAM_IDLE_MS: { type: 'text', value: dreamIdleMs },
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
    stream(path, signal = AbortSignal.timeout(8000)) {
      return worker.dispatchFetch(`${origin}/api${path}`, {
        headers: { [jwtHeader]: jwt, accept: 'text/event-stream' }, signal, redirect: 'manual',
      });
    },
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

async function completed(client, path, field, snapshot, status = 'done') {
  const deadline = Date.now() + 6000;
  while (snapshot[field]?.status === 'pending' && Date.now() < deadline) {
    await delay(40);
    snapshot = await client.request(path);
  }
  assert.equal(snapshot[field]?.status, status, JSON.stringify(snapshot));
  return snapshot;
}

function openRouter(respond = () => undefined, exchange = () => Response.json({ key: providerKey })) {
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
    assert.equal(body.reasoning?.effort, 'low', 'Gemini 4 Neon does not accept minimal reasoning');
    assert.equal(body.max_tokens, 2400);
    assert.equal(body.response_format, undefined);
    const user = body.messages.findLast(({ role }) => role === 'user');
    const text = typeof user?.content === 'string' ? user.content : user?.content.map(({ text }) => text).join('');
    let payload;
    try { payload = JSON.parse(text); } catch { /* Native user turns are prose. */ }
    const expectedTool = payload?.turns ? 'publish_study_adjustments'
      : payload?.action || !payload?.topic ? undefined
        : payload.questions ? 'publish_lesson_draft'
          : payload.skill ? 'publish_diagnostic' : 'publish_skill_map';
    const tools = (body.tools ?? []).map(({ type, function: { name } }) => ({ type, name }));
    assert.deepEqual(tools, expectedTool ? [{ type: 'function', name: expectedTool }] : []);
    assert.deepEqual(body.tool_choice, expectedTool ? { type: 'function', function: { name: expectedTool } } : undefined);
    const next = await respond(payload ?? { input: text }, body.messages);
    assert.ok(next !== undefined, 'unexpected provider call');
    const chunk = { id: 'chatcmpl-local', object: 'chat.completion.chunk', created: 1, model };
    const encoder = new TextEncoder();
    const tool = expectedTool && typeof next !== 'string' && !Array.isArray(next);
    const parts = tool ? [{ role: 'assistant',
      tool_calls: [{ index: 0, id: 'call_' + crypto.randomUUID().replaceAll('-', ''), type: 'function',
        function: { name: expectedTool, arguments: JSON.stringify(next) } }],
    }] : Array.isArray(next) ? next : [next];
    async function* frames() {
      for (const part of parts) {
        const content = await part;
        const delta = typeof content === 'string' ? { role: 'assistant', content } : content;
        yield { ...chunk, choices: [{ index: 0, delta, finish_reason: null }] };
      }
      yield { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 } };
    }
    const stream = frames();
    return new Response(new ReadableStream({
      async pull(controller) {
        const frame = await stream.next();
        if (frame.done) {
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        } else controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame.value)}\n\n`));
      },
      cancel() { void stream.return(); },
    }), { headers: { 'content-type': 'text/event-stream' } });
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
  const worker = await openPilot(t, openRouter(undefined, (body) => {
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
  const back = `#/topics/${crypto.randomUUID()}/skills/${crypto.randomUUID()}/diagnostic`;
  auth = await beginOAuth(client, back);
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
  assert.equal(new URLSearchParams(connected.redirect.split('?')[1]).get('back'), back);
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
  const worker = await openPilot(t, openRouter(undefined, async () => {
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

test('maps eagerly queue diagnostics, passing clears a skill, and a miss opens its warmed lesson', async (t) => {
  const draftStarted = Promise.withResolvers();
  const releaseDraft = Promise.withResolvers();
  const diagnosticsStarted = Promise.withResolvers();
  const quizCalls = new Set();
  const draftCalls = new Map();
  let directStarts = 0;
  const openings = [
    { text: 'Each process gets its own view of addresses.', question: 'Can two processes use the same virtual address?' },
    { text: 'A page table maps virtual page numbers to physical frames.', question: 'Which part of a virtual address selects the page-table entry?' },
    { text: 'Copy-on-write delays copying until the first write.', question: 'Who keeps the old page after the child writes?' },
  ];
  const worker = await openPilot(t, openRouter(async ({ skill, questions, action }) => {
    if (!skill) return { skills: Object.keys(diagnostics) };
    if (action) {
      directStarts++;
      return 'What is virtual memory?';
    }
    if (questions) {
      draftCalls.set(skill, (draftCalls.get(skill) ?? 0) + 1);
      if (skill === 'Virtual memory') {
        draftStarted.resolve();
        await releaseDraft.promise;
      }
      return { openings };
    }
    quizCalls.add(skill);
    if (quizCalls.size === 2) diagnosticsStarted.resolve();
    return { questions: diagnostics[skill] };
  }));
  const client = browser(worker);
  await connectFixture(client);
  const create = { id: crypto.randomUUID(), name: 'Operating systems' };
  const topic = await client.request('/topics', { method: 'POST', body: create, status: 201 });
  try {
    await Promise.race([diagnosticsStarted.promise, delay(6000, undefined, { ref: false }).then(() => assert.fail('Diagnostics were not requested until opening a view'))]);
    assert.deepEqual(await client.request('/topics', { method: 'POST', body: create, status: 201 }), topic);
    await client.request('/topics', { method: 'POST', body: { ...create, name: 'Probability' }, status: 409 });
    assert.deepEqual((await client.request('/home')).topics, [topic]);
    const topicPath = `/topics/${topic.id}`;
    const plan = await completed(client, topicPath, 'plan', await client.request(topicPath));
    const [memory, scheduling] = plan.skills;
    assert.equal(memory.name, 'Virtual memory');
    assert.equal(scheduling.name, 'Scheduling');
    const lesson = `${topicPath}/skills/${memory.id}`;
    const diagnostic = `${lesson}/diagnostic`;
    const first = (await completed(client, diagnostic, 'generation', await client.request(diagnostic))).progress;
    assert.equal(first.status, 'active');
    assert.equal(first.number, 1);
    assert.equal(first.total, 3);
    assert.equal(first.question.options.length, 4);
    assert.equal('correct' in first.question, false);
    await client.request(diagnostic, { method: 'POST', body: { id: crypto.randomUUID(), kind: 'hint' }, status: 400 });
    await client.request(lesson, { method: 'POST', body: { id: crypto.randomUUID(), kind: 'easier' }, status: 400 });
    const choose = (question, label) => {
      const option = question.options.indexOf(label);
      assert.ok(option >= 0, `Missing choice: ${label}`);
      return { id: crypto.randomUUID(), kind: 'choice', questionId: question.id, option };
    };
    const answer = choose(first.question, 'Address space');
    const second = (await client.request(diagnostic, { method: 'POST', body: answer })).progress;
    await Promise.race([draftStarted.promise, delay(5000, undefined, { ref: false }).then(() => assert.fail('The first answer did not start lesson preparation'))]);
    assert.equal(second.number, 2);
    assert.deepEqual((await client.request(diagnostic)).progress, second);
    assert.deepEqual((await client.request(diagnostic, { method: 'POST', body: answer })).progress, second);
    await client.request(diagnostic, { method: 'POST', body: { ...answer, id: crypto.randomUUID() }, status: 409 });
    const third = (await client.request(diagnostic, { method: 'POST', body: choose(second.question, 'A run queue') })).progress;
    assert.equal(third.number, 3);
    const result = await client.request(diagnostic, { method: 'POST', body: choose(third.question, 'The writer gets a private page') });
    assert.deepEqual(result.progress, { status: 'complete', correct: 2, total: 3, passed: false });
    const start = { id: crypto.randomUUID(), kind: 'start' };
    const waiting = await client.request(lesson, { method: 'POST', body: start });
    assert.equal(waiting.preparation?.status, 'pending');
    assert.equal(waiting.started, false);
    assert.deepEqual(waiting.messages, []);
    releaseDraft.resolve();
    await completed(client, lesson, 'preparation', await client.request(lesson));
    await worker.unsafeEvictDurableObject('sneakstudy-test', 'Learner', { name: 'camden' });
    const practice = await client.request(lesson, { method: 'POST', body: start });
    assert.equal(practice.started, true);
    assert.match(practice.messages.at(-1).text, /Which part of a virtual address selects the page-table entry/);
    assert.deepEqual((await client.request(lesson, { method: 'POST', body: start })).messages, practice.messages);
    assert.equal(draftCalls.get('Virtual memory'), 1);
    assert.equal(directStarts, 0, 'Opening the prepared lesson did not need another model call');

    const passedLesson = `${topicPath}/skills/${scheduling.id}`;
    const passPath = `${passedLesson}/diagnostic`;
    let check = await completed(client, passPath, 'generation', await client.request(passPath));
    await client.request('/provider', { method: 'DELETE' });
    for (const item of diagnostics.Scheduling) {
      check = await client.request(passPath, { method: 'POST', body: choose(check.progress.question, item.options[item.correct]) });
    }
    assert.deepEqual(check.progress, { status: 'complete', correct: 3, total: 3, passed: true });
    await worker.unsafeEvictDurableObject('sneakstudy-test', 'Learner', { name: 'camden' });
    assert.deepEqual((await client.request(passPath)).progress, check.progress);
    const skills = (await client.request(topicPath)).skills;
    assert.equal(skills[1].diagnostic, 'passed');
    assert.equal(skills[1].level, 'Unassessed', 'Recognition is not independent recall');
    assert.equal(skills[1].started, false);
    assert.deepEqual((await client.request(passedLesson)).messages, []);
    await client.request(passedLesson, { method: 'POST', body: { id: crypto.randomUUID(), kind: 'start' }, status: 409 });
  } finally {
    releaseDraft.resolve();
  }
});

test('tutoring streams native prose and a quiet-period Workflow updates focus and review', async (t) => {
  const firstText = 'What happens on a write';
  const remainder = ' to a copy-on-write page?';
  const releaseText = Promise.withResolvers();
  const reply = 'A write to a shared copy-on-write page faults. The kernel gives the writer a private page.';
  const learnerAnswer = 'The write traps so the child can use a private copy of the page.';
  const secondAnswer = 'The parent keeps the old bytes because the child writes its new page.';
  const nextFocus = 'Explain what the parent sees after the child writes again.';
  const topicFocus = 'Compare page mappings before and after a write.';
  const cardPrompt = 'What happens on a write to a shared copy-on-write page?';
  const cardAnswer = 'The kernel gives the writer a private page.';
  let dreams = 0;
  const worker = await openPilot(t, openRouter(({ topic, skill, action, input, turns }) => {
    if (turns) {
      dreams++;
      const first = turns.find(turn => turn.learner?.text === learnerAnswer);
      const second = turns.find(turn => turn.learner?.text === secondAnswer);
      assert.ok(first && second, 'Dreaming reads the settled conversation after the quiet period');
      return {
        evidence: [{ turnId: second.id, learnerId: second.learner.id, quote: secondAnswer,
          observation: 'Distinguishes the parent mapping from the child’s copied page.' }],
        nextFocus, topicFocus,
        card: { turnId: first.id, tutorId: first.tutor.id, prompt: cardPrompt, answer: cardAnswer },
      };
    }
    if (action === 'start') return [{ role: 'assistant', reasoning_content: 'private reasoning' }, firstText, releaseText.promise];
    if (input === learnerAnswer) return `${reply}\n\nWhat does the parent process see after the write?`;
    if (input === secondAnswer) return 'The parent sees the old bytes. Its mapping did not change.\n\nWhat does a second write by the child do?';
    if (!topic) throw new Error(`Unexpected tutoring input: ${input}`);
    return !skill ? { skills: Object.keys(diagnostics) } : { questions: diagnostics[skill] };
  }), true, '5500');
  const client = browser(worker);
  const outsider = browser(worker, rejectedJWT);
  await connectFixture(client);
  const topic = await client.request('/topics', { method: 'POST', body: { id: crypto.randomUUID(), name: 'Operating systems' }, status: 201 });
  const topicPath = `/topics/${topic.id}`;
  const plan = await completed(client, topicPath, 'plan', await client.request(topicPath));
  assert.deepEqual(plan.skills.map((skill) => skill.name), ['Virtual memory', 'Scheduling']);
  const lessonPath = `${topicPath}/skills/${plan.skills[0].id}`;
  const turn = async (body) => completed(client, lessonPath, 'turn', await client.request(lessonPath, { method: 'POST', body }));
  const start = { id: crypto.randomUUID(), kind: 'start' };
  const streamPath = `${lessonPath}/stream?operationId=${start.id}`;
  const pending = await client.request(lessonPath, { method: 'POST', body: start });
  assert.equal(pending.turn.status, 'pending');
  const showPartial = async () => {
    const response = await client.stream(streamPath);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes(firstText)) {
      const frame = await reader.read();
      assert.equal(frame.done, false, `No partial response: ${text}`);
      text += decoder.decode(frame.value, { stream: true });
    }
    assert.match(text, /event: text/);
    assert.doesNotMatch(text, /private reasoning|copy-on-write page/);
    return reader;
  };
  try {
    assert.equal((await outsider.stream(streamPath)).status, 403);
    assert.equal((await client.stream(`${topicPath}/skills/${plan.skills[1].id}/stream?operationId=${start.id}`)).status, 404);
    await (await showPartial()).cancel();
    const resumedStream = await showPartial();
    assert.equal((await client.request(lessonPath)).turn.status, 'pending', 'Text arrives before the Pi submission settles');
    releaseText.resolve(remainder);
    let tail = '';
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await resumedStream.read();
      if (done) break;
      tail += decoder.decode(value, { stream: true });
    }
    assert.match(tail, /event: settled/);
  } finally {
    releaseText.resolve(remainder);
  }
  const started = await completed(client, lessonPath, 'turn', await client.request(lessonPath));
  assert.deepEqual(started.messages.map(message => message.text), [firstText + remainder]);
  const answer = { id: crypto.randomUUID(), kind: 'answer', text: learnerAnswer };
  const learned = await turn(answer);
  assert.match(learned.messages.at(-1).text, /private page/);
  assert.deepEqual(learned.saved, [], 'The lesson does not wait for dreaming');
  const last = { id: crypto.randomUUID(), kind: 'answer', text: secondAnswer };
  const lastTurn = await turn(last);
  assert.equal(lastTurn.messages.filter(message => message.text === learnerAnswer).length, 1);
  assert.equal((await client.request(topicPath)).skills[0].level, 'Unassessed', 'Tutoring prose does not claim mastery');
  const limit = Date.now() + 12000;
  let reflected = await client.request(topicPath);
  while (!reflected.skills[0].nextFocus && Date.now() < limit) {
    await delay(60);
    reflected = await client.request(topicPath);
  }
  assert.equal(reflected.skills[0].nextFocus, nextFocus);
  assert.equal(reflected.nextFocus, topicFocus);
  assert.equal(reflected.skills[0].level, 'Unassessed', 'Dream evidence is not an automatic grade');
  assert.equal(dreams, 1, 'The newer answer supersedes the previous Workflow');
  assert.deepEqual((await turn(last)).messages, lastTurn.messages);

  await client.request('/provider', { method: 'DELETE' });
  await worker.unsafeEvictDurableObject('sneakstudy-test', 'Learner', { name: 'camden' });
  assert.equal((await client.request(topicPath)).skills[0].nextFocus, nextFocus);
  const resumed = await client.request(lessonPath);
  assert.deepEqual(resumed.messages, lastTurn.messages);
  assert.equal(resumed.saved[0]?.prompt, cardPrompt);
  const hits = await client.request('/search?q=copy-on-write');
  assert.ok(hits.some(hit => hit.kind === 'lesson' && resumed.messages.some(message => message.id === hit.sourceId && message.text.includes(reply))));
  assert.ok(hits.some(hit => hit.kind === 'review' && hit.id === resumed.saved[0].id));
  await outsider.request('/search?q=copy-on-write', { status: 403 });
  await outsider.request('/review', { status: 403 });

  const batch = await client.request(`/review?topicId=${topic.id}`);
  assert.equal(batch.length, 1, 'Replay does not duplicate a card');
  const [card] = batch;
  assert.equal(card.answer, cardAnswer);
  assert.equal(card.sourceId, learned.messages.at(-1).id);
  const rating = { id: crypto.randomUUID(), cardId: card.id, revision: card.revision, rating: 'good' };
  await client.request('/review', { method: 'POST', body: rating });
  await client.request('/review', { method: 'POST', body: rating });
  await client.request('/review', { method: 'POST', body: { ...rating, id: crypto.randomUUID() }, status: 409 });
  assert.deepEqual(await client.request('/review'), []);
});

test('native Pi tutoring preserves previous-release history, grades, and review links', async (t) => {
  const topic = { id: crypto.randomUUID(), name: 'Operating systems' };
  const skill = { id: crypto.randomUUID(), name: 'Virtual memory' };
  const topicPath = `/topics/${topic.id}`;
  const lessonPath = `${topicPath}/skills/${skill.id}`;
  const start = { id: crypto.randomUUID(), kind: 'start' };
  const firstAnswer = { id: crypto.randomUUID(), kind: 'answer', text: 'The writer receives a private page.' };
  const firstCheck = 'What happens when a process writes to a shared copy-on-write page?';
  const openCheck = 'What does the parent process see after the child writes?';
  const oldMessages = [
    { id: `${start.id}:tutor`, role: 'tutor', text: firstCheck },
    { id: `${firstAnswer.id}:learner`, role: 'learner', text: firstAnswer.text },
    { id: `${firstAnswer.id}:tutor`, role: 'tutor', text: `The child gets a private page.\n\n${openCheck}` },
  ];
  const oldCard = { id: crypto.randomUUID(), prompt: firstCheck };
  const cardAnswer = 'The writer receives a private page.';
  const answer = { id: crypto.randomUUID(), kind: 'answer', text: 'The parent still sees the original bytes.' };
  const reply = 'The child writes to a separate physical page, so the original bytes stay visible to the parent.\n\nWhat happens on the next write by the child?';
  let answerRequests = 0;
  const worker = await openPilot(t, openRouter(({ input }, history) => {
    answerRequests++;
    assert.equal(input, answer.text);
    const previous = history.findLast(message => message.role === 'assistant');
    assert.match(typeof previous?.content === 'string' ? previous.content : previous?.content.map(({ text }) => text).join('') ?? '', /What does the parent process see/);
    return reply;
  }));
  const client = browser(worker);
  await connectFixture(client);
  const learner = { name: 'camden' };
  const sql = await worker.unsafeGetDurableObjectStorage('sneakstudy-test', 'Learner', learner);

  // Seed only the SQL state written by the previous release, without creating a lesson document.
  await sql.exec('INSERT INTO tutor_topics (id, name) VALUES (?, ?)', topic.id, topic.name);
  await sql.exec(`INSERT INTO tutor_skills (id, topic_id, name, position, level, question, question_id)
    VALUES (?, ?, ?, 0, 'Practiced', ?, ?)`, skill.id, topic.id, skill.name, openCheck, oldMessages[2].id);
  for (const action of [start, firstAnswer]) {
    await sql.exec(`INSERT INTO tutor_operations (id, topic_id, skill_id, lane, input, status)
      VALUES (?, ?, ?, 'lesson', ?, 'done')`, action.id, topic.id, skill.id, JSON.stringify(action));
  }
  for (const message of oldMessages) {
    await sql.exec('INSERT INTO tutor_messages (id, skill_id, role, text) VALUES (?, ?, ?, ?)',
      message.id, skill.id, message.role, message.text);
  }
  await sql.exec(`INSERT INTO tutor_evidence (answer_id, skill_id, check_id, check_key, grade, quote, assisted)
    VALUES (?, ?, ?, ?, 'demonstrated', ?, 0)`, oldMessages[1].id, skill.id, oldMessages[0].id, firstCheck.toLowerCase(), firstAnswer.text);
  await sql.exec('INSERT INTO tutor_saved (skill_id, id, prompt) VALUES (?, ?, ?)', skill.id, oldCard.id, oldCard.prompt);
  const due = new Date(0);
  await sql.exec(`INSERT INTO app_card (id, topic_id, topic_name, skill_id, source_id, prompt, answer, normalized_prompt, schedule, due_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    oldCard.id, topic.id, topic.name, skill.id, oldMessages[2].id, oldCard.prompt, cardAnswer,
    firstCheck.toLowerCase().slice(0, -1).replaceAll('-', ' '), JSON.stringify(createEmptyCard(due)), due.getTime());
  await sql.exec('ALTER TABLE tutor_skills DROP COLUMN lesson_started');

  await worker.unsafeEvictDurableObject('sneakstudy-test', 'Learner', learner);
  const imported = await client.request(lessonPath);
  assert.equal(imported.started, true);
  assert.deepEqual(imported.messages, oldMessages);
  assert.deepEqual(imported.saved, [oldCard]);
  assert.equal((await client.request(topicPath)).skills[0].level, 'Practiced');

  await worker.unsafeEvictDurableObject('sneakstudy-test', 'Learner', learner);
  const result = await completed(client, lessonPath, 'turn', await client.request(lessonPath, { method: 'POST', body: answer }));
  const newTutor = result.messages.at(-1);
  assert.equal(newTutor.text, reply);
  const allMessages = [...oldMessages, { id: `${answer.id}:learner`, role: 'learner', text: answer.text }, newTutor];
  assert.deepEqual(result.messages, allMessages);
  assert.deepEqual(result.saved, [oldCard]);
  assert.equal((await client.request(topicPath)).skills[0].level, 'Practiced', 'Native turns preserve the existing lesson grade');
  assert.deepEqual(await sql.exec('SELECT id, role, text FROM tutor_messages WHERE skill_id = ? ORDER BY seq', skill.id), oldMessages,
    'The new turn must not be written back to the legacy message table');

  await worker.unsafeEvictDurableObject('sneakstudy-test', 'Learner', learner);
  assert.deepEqual((await client.request(lessonPath)).messages, allMessages);
  const replay = await client.request(lessonPath, { method: 'POST', body: answer });
  assert.deepEqual(replay.messages, allMessages);
  assert.deepEqual(replay.saved, [oldCard]);

  // Re-create the durable boundary after Pi commits but before the SQL projections settle.
  await sql.exec("UPDATE tutor_operations SET status = 'pending' WHERE id = ?", answer.id);
  await sql.exec("UPDATE tutor_skills SET level = 'Practiced' WHERE id = ?", skill.id);
  await worker.unsafeEvictDurableObject('sneakstudy-test', 'Learner', learner);
  const recovered = await completed(client, lessonPath, 'turn', await client.request(lessonPath));
  assert.deepEqual(recovered.messages, allMessages);
  assert.equal((await client.request(topicPath)).skills[0].level, 'Practiced');
  assert.equal(answerRequests, 1, 'Recovering SQL projections does not call the tutor again');
  const [review] = await client.request(`/review?topicId=${topic.id}`);
  assert.equal(review?.id, oldCard.id);
  assert.equal(review.sourceId, oldMessages[2].id);
  assert.equal(review.answer, cardAnswer);
  const hits = await client.request('/search?q=separate physical page');
  assert.ok(hits.some((hit) => hit.kind === 'lesson' && hit.sourceId === newTutor.id));
});
