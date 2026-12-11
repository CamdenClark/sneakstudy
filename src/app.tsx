import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Home, Lesson, Rating, ReviewCard, SearchHit, Topic, TopicDetail, TurnInput } from './shared';
import { action, ApiError, describe, readLocal, request, SessionChanged, useOnline, useOperation, useRatingQueue, useResource, useWork, writeLocal } from './ui-state';
import type { RatingQueue, Request } from './ui-state';
import './app.css';

type AccountHome = Home & { account: string };
type Thread = { topicId: string; skillId: string };
type Source = { kind: 'lesson' | 'review'; id: string; fallback?: string };
type ConnectionResult = 'connected' | 'failed' | 'cancelled';
type Route =
  | { page: 'today' | 'topics' | 'missing' }
  | { page: 'topic'; topicId: string }
  | ({ page: 'lesson'; source?: Source } & Thread)
  | { page: 'review'; topicId?: string }
  | { page: 'search'; q: string }
  | { page: 'settings'; back?: string; connection?: ConnectionResult };

const today = '#/today';
const topics = '#/topics';
const settings = '#/settings';
const authEvent = 'sneakstudy:session';
const suggestions = ['Operating systems', 'Probability', 'Spanish conversation'];
const dateFormat = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric' });

function topicUrl(topicId: string) {
  return `${topics}/${encodeURIComponent(topicId)}`;
}

function lessonUrl({ topicId, skillId }: Thread, source?: Source) {
  const url = `${topicUrl(topicId)}/skills/${encodeURIComponent(skillId)}`;
  if (!source) return url;
  const query = new URLSearchParams({ kind: source.kind, source: source.id });
  if (source.fallback) query.set('message', source.fallback);
  return `${url}?${query}`;
}

function parseRoute(address: string): Route {
  const question = address.indexOf('?');
  const path = question === -1 ? address : address.slice(0, question);
  const query = new URLSearchParams(question === -1 ? '' : address.slice(question + 1));
  switch (path) {
    case '': case '#': case '#/': case today: return { page: 'today' };
    case topics: return { page: 'topics' };
    case '#/review': return { page: 'review', topicId: query.get('topicId') || undefined };
    case '#/search': return { page: 'search', q: query.get('q') || '' };
    case settings: {
      const back = query.get('back') || undefined;
      const result = query.get('connection');
      const connection = result === 'connected' || result === 'failed' || result === 'cancelled' ? result : undefined;
      return { page: 'settings', back: back?.startsWith(`${topics}/`) || back === topics || back === today ? back : undefined, connection };
    }
  }
  const match = /^#\/topics\/([^/]+)(?:\/skills\/([^/]+))?$/.exec(path);
  if (match) {
    try {
      const topicId = decodeURIComponent(match[1]!);
      if (!match[2]) return { page: 'topic', topicId };
      const id = query.get('source');
      const kind = query.get('kind');
      const source: Source | undefined = id && (kind === 'lesson' || kind === 'review') ? { kind, id, fallback: query.get('message') || undefined } : undefined;
      return { page: 'lesson', topicId, skillId: decodeURIComponent(match[2]), source };
    } catch {
      // A malformed deep link should not prevent opening the app.
    }
  }
  return { page: 'missing' };
}

function useAddress() {
  const [address, setAddress] = useState(window.location.hash);
  useEffect(() => {
    const onHash = () => setAddress(window.location.hash);
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return address;
}

function resetRoute() {
  window.history.replaceState(null, '', today);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

function PageTitle({ label, title, detail, aside }: { label?: string; title: string; detail?: string; aside?: ReactNode }) {
  return <header className="page-title">
    <div>{label && <p className="eyebrow">{label}</p>}<h1>{title}</h1>{detail && <p className="lede">{detail}</p>}</div>
    {aside && <div className="page-aside">{aside}</div>}
  </header>;
}

function Status({ children }: { children: ReactNode }) {
  return <p className="status" role="status"><span className="status-dot" aria-hidden="true" />{children}</p>;
}

function Problem({ children, retry, label = 'Try again' }: { children: ReactNode; retry?: () => void; label?: string }) {
  return <div className="notice error" role="alert"><span>{children}</span>{retry && <button type="button" className="text-button" onClick={retry}>{label}</button>}</div>;
}

function ConnectionPrompt({ back, text = 'Connect OpenRouter to start learning. Saved lessons and reviews still work without it.' }: { back: string; text?: string }) {
  return <aside className="notice connection"><span>{text}</span><a href={`${settings}?${new URLSearchParams({ back })}`}>Connect OpenRouter</a></aside>;
}

type Session =
  | { kind: 'loading'; label: string }
  | { kind: 'guest'; problem?: string }
  | { kind: 'error'; problem: string; retry: () => void }
  | { kind: 'user'; home: AccountHome; version: number };

function App() {
  const [session, setSession] = useState<Session>({ kind: 'loading', label: 'Opening your study desk…' });
  const version = useRef(0);
  const loadSession = useCallback(async (): Promise<void> => {
    const current = ++version.current;
    setSession({ kind: 'loading', label: 'Opening your study desk…' });
    try {
      const home = await request<AccountHome>('/home');
      if (current === version.current) setSession({ kind: 'user', home, version: current });
    } catch (cause) {
      if (current !== version.current) return;
      if (cause instanceof ApiError && cause.status === 401) setSession({ kind: 'guest' });
      else if (cause instanceof ApiError && cause.status === 403) setSession({ kind: 'guest', problem: 'Use your approved email address to sign in.' });
      else setSession({ kind: 'error', problem: describe(cause, 'Couldn’t open your study desk.'), retry: () => void loadSession() });
    }
  }, []);
  const expireSession = useCallback(() => {
    ++version.current;
    resetRoute();
    setSession({ kind: 'guest', problem: 'Your session ended. Sign in to continue.' });
  }, []);
  useEffect(() => {
    void loadSession();
    const storage = (event: StorageEvent) => {
      if (event.key === authEvent) expireSession();
    };
    const show = (event: PageTransitionEvent) => {
      if (event.persisted) void loadSession();
    };
    window.addEventListener('storage', storage);
    window.addEventListener('pageshow', show);
    return () => {
      window.removeEventListener('storage', storage);
      window.removeEventListener('pageshow', show);
    };
  }, [loadSession, expireSession]);
  const accountChanged = useCallback(() => {
    resetRoute();
    void loadSession();
  }, [loadSession]);
  const call = useCallback<Request>(async <T,>(path: string, init?: RequestInit) => {
    if (session.kind !== 'user' || session.version !== version.current) throw new SessionChanged();
    try {
      const result = await request<T>(path, init);
      if (session.version !== version.current) throw new SessionChanged();
      return result;
    } catch (cause) {
      if (session.version !== version.current) throw new SessionChanged();
      if (cause instanceof ApiError && cause.status === 401) {
        expireSession();
        throw new SessionChanged();
      }
      throw cause;
    }
  }, [session, expireSession]);
  function signOut() {
    ++version.current;
    setSession({ kind: 'loading', label: 'Signing out…' });
    writeLocal(authEvent, crypto.randomUUID());
    window.location.assign('/cdn-cgi/access/logout');
  }
  if (session.kind === 'user') return <Workspace key={session.version} initial={session.home} call={call} signOut={signOut} accountChanged={accountChanged} />;
  return <div className="guest-layout">
    <header className="shell masthead"><span className="wordmark"><span aria-hidden="true" className="mark" />Sneakstudy</span><span className="eyebrow">Private pilot</span></header>
    <main className="shell guest-main">
      {session.kind === 'guest' ? <SignIn problem={session.problem} /> : <section className="panel guest-panel">
        <PageTitle label="Private study desk" title="Sneakstudy" />
        {session.kind === 'loading' ? <Status>{session.label}</Status> : <Problem retry={session.retry}>{session.problem}</Problem>}
      </section>}
    </main>
  </div>;
}

function SignIn({ problem }: { problem?: string }) {
  return <section className="panel guest-panel">
    <PageTitle label="Private study desk" title="Sign in" detail="Use the one-time code sent to your approved email address." />
    {problem && <Problem>{problem}</Problem>}
    <a className="button primary" href="/">Continue to sign-in</a>
  </section>;
}

type Resume = { last?: Thread; skills: Record<string, string> };

function resumeFrom(key: string): Resume {
  const value = readLocal(key);
  if (value) {
    try { return JSON.parse(value) as Resume; } catch { /* an unreadable preference can be discarded */ }
  }
  return { skills: {} };
}

function Workspace({ initial, call, signOut, accountChanged }: { initial: AccountHome; call: Request; signOut: () => void; accountChanged: () => void }) {
  const [home, setHome] = useState(initial);
  const [refreshingHome, setRefreshingHome] = useState(false);
  const [createdTopic, setCreatedTopic] = useState<Topic | null>(null);
  const resumeKey = `sneakstudy:resume:${encodeURIComponent(home.account)}`;
  const [resume, setResume] = useState(() => resumeFrom(resumeKey));
  const markResume = useCallback((thread: Thread) => {
    setResume(prev => prev.last?.topicId === thread.topicId && prev.last.skillId === thread.skillId ? prev : {
      last: thread,
      skills: { ...prev.skills, [thread.topicId]: thread.skillId },
    });
  }, []);
  useEffect(() => writeLocal(resumeKey, JSON.stringify(resume)), [resume, resumeKey]);
  const address = useAddress();
  const route = parseRoute(address);
  const main = useRef<HTMLElement>(null);
  useEffect(() => {
    main.current?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
    setCreatedTopic(current => current && address !== topicUrl(current.id) ? null : current);
  }, [address]);
  const refreshVersion = useRef(0);
  const refreshHome = useCallback(() => {
    const current = ++refreshVersion.current;
    setRefreshingHome(true);
    void call<AccountHome>('/home').then(updated => {
      if (updated.account !== initial.account) accountChanged();
      else if (current === refreshVersion.current) setHome(updated);
    }).catch(() => { /* Keep showing the last known desk until the connection returns. */ }).finally(() => {
      if (current === refreshVersion.current) setRefreshingHome(false);
    });
  }, [call, initial.account, accountChanged]);
  const online = useOnline();
  useEffect(() => {
    window.addEventListener('online', refreshHome);
    return () => window.removeEventListener('online', refreshHome);
  }, [refreshHome]);
  const lastPage = useRef(route.page);
  useEffect(() => {
    if (route.page === 'today' && lastPage.current !== 'today' && navigator.onLine) refreshHome();
    lastPage.current = route.page;
  }, [route.page, refreshHome]);
  const queue = useRatingQueue(home.account, call, refreshHome);
  function topicCreated(topic: Topic) {
    ++refreshVersion.current;
    setRefreshingHome(false);
    setHome(h => ({ ...h, topics: [...h.topics.filter(existing => existing.id !== topic.id), topic] }));
    if (window.location.hash !== topics) return;
    setCreatedTopic(topic);
    window.location.hash = topicUrl(topic.id);
  }
  function updateProvider(connected: boolean) {
    setHome(h => ({ ...h, connected }));
    refreshHome();
  }
  const current = route.page === 'topic' || route.page === 'lesson' ? 'topics' : route.page === 'review' ? 'today' : route.page;
  const lastTopic = resume.last && home.topics.find(topic => topic.id === resume.last?.topicId);
  let page: ReactNode;
  switch (route.page) {
    case 'today': page = <Today home={home} refreshing={refreshingHome} resume={lastTopic ? resume.last : undefined} topic={lastTopic} />; break;
    case 'topics': page = <Topics home={home} resume={resume} call={call} onCreate={topicCreated} />; break;
    case 'topic': page = <TopicPage key={route.topicId} topicId={route.topicId} connected={home.connected} call={call} resume={resume.skills[route.topicId]} created={createdTopic?.id === route.topicId ? createdTopic : undefined} />; break;
    case 'lesson': page = <LessonPage key={`${route.topicId}/${route.skillId}`} thread={route} source={route.source} connected={home.connected} call={call} markResume={markResume} />; break;
    case 'review': page = <ReviewPage key={route.topicId || ''} topicId={route.topicId} topic={home.topics.find(t => t.id === route.topicId)} call={call} queue={queue} refreshHome={refreshHome} />; break;
    case 'search': page = <SearchPage key={route.q} q={route.q} call={call} />; break;
    case 'settings': page = <SettingsPage connected={home.connected} call={call} back={route.back} connection={route.connection} onProvider={updateProvider} signOut={signOut} />; break;
    default: page = <><PageTitle label="Study desk" title="Page not found" detail="This link doesn’t point to a page on your study desk." /><a className="button secondary" href={today}>Back to Today</a></>;
  }
  return <>
    <button className="skip" onClick={() => main.current?.focus()}>Skip to content</button>
    <header className="shell masthead">
      <a className="wordmark" href={today}><span aria-hidden="true" className="mark" />Sneakstudy</a>
      <nav aria-label="Study desk" className="nav">
        {(['today', 'topics', 'search', 'settings'] as const).map(item => <a key={item} href={`#/${item}`} aria-current={current === item ? 'page' : undefined}>{item}</a>)}
      </nav>
    </header>
    <main className="shell desk" ref={main} tabIndex={-1}>
      {!online && <div className="notice offline" role="status">Offline · You can keep reviewing questions already loaded.</div>}
      {queue.notice && <div className="notice" role="alert"><span>{queue.notice}</span><button className="text-button" onClick={queue.dismiss}>Dismiss</button></div>}
      {queue.pending.length > 0 && <div className="notice" role="status"><span>{queue.sending ? 'Syncing ratings…' : `Saved on this device · ${queue.pending.length} ${queue.pending.length === 1 ? 'rating' : 'ratings'} waiting to sync.`}{queue.error && <> {queue.error}</>}</span>{online && !queue.sending && <button className="text-button" onClick={() => void queue.flush()}>Retry sync</button>}</div>}
      {page}
    </main>
  </>;
}

function Today({ home, refreshing, resume, topic }: { home: Home; refreshing: boolean; resume?: Thread; topic?: Topic }) {
  const count = home.dueCount;
  return <>
    <PageTitle label="Study desk" title="Today" aside={<time className="eyebrow">{dateFormat.format(new Date())}</time>} />
    <div className="today-grid">
      <section className="panel featured" aria-labelledby="due-heading" aria-busy={refreshing}>
        <p className="eyebrow">Review queue</p>
        <div className="due-line"><span className="due-number" data-testid="due-count">{count}</span><h2 id="due-heading">{count === 1 ? 'question due' : 'questions due'}</h2></div>
        {!count && refreshing ? <Status>Checking for due questions…</Status> : <p>{count ? 'Take a minute to recall what you learned. You can stop after any question.' : 'Nothing due right now. New reviews will show up here when they’re ready.'}</p>}
        {!!count && <a className="button primary" href="#/review">Quick review</a>}
      </section>
      <section className="panel" aria-labelledby="resume-heading">
        <p className="eyebrow">Learning</p>
        <h2 id="resume-heading">{resume && topic ? topic.name : 'Pick up a topic'}</h2>
        <p>{resume && topic ? 'Return to the lesson where you left off.' : home.topics.length ? 'Open a topic map to see your skills and choose a lesson.' : 'Choose a topic and work through one skill at a time.'}</p>
        <a className="button secondary" href={resume && topic ? lessonUrl(resume) : topics}>{resume && topic ? 'Resume lesson' : 'Browse topics'}</a>
      </section>
    </div>
    {!home.connected && <ConnectionPrompt back={today} />}
  </>;
}

function Topics({ home, resume, call, onCreate }: { home: Home; resume: Resume; call: Request; onCreate: (topic: Topic) => void }) {
  const [name, setName] = useState('');
  const requestKey = (name: string) => `sneakstudy:new-topic:${encodeURIComponent(home.account)}:${encodeURIComponent(name)}`;
  const operation = useOperation<{ id: string; name: string }, Topic>(call, '/topics', (topic, input) => {
    try { localStorage.removeItem(requestKey(input.name)); } catch { /* Storage is optional. */ }
    onCreate(topic);
  });
  const { last, sending, error } = operation;
  function create(value: string) {
    const trimmed = value.trim();
    if (!home.connected || !trimmed || sending) return;
    const existing = home.topics.find(topic => topic.name.toLowerCase() === trimmed.toLowerCase());
    if (existing) { window.location.hash = topicUrl(existing.id); return; }
    const key = requestKey(trimmed);
    const id = last?.name === trimmed ? last.id : readLocal(key) ?? crypto.randomUUID();
    writeLocal(key, id);
    void operation.send({ id, name: trimmed });
  }
  return <>
    <PageTitle label="Learn" title="Topics" detail="Choose what to learn, then work through one skill at a time." />
    <section className="panel" aria-labelledby="your-topics">
      <h2 id="your-topics">Your topics</h2>
      {!home.topics.length ? <p className="muted">No topics yet.</p> : <ul className="plain-list topics-list">
        {home.topics.map(topic => {
          const skillId = resume.skills[topic.id];
          return <li key={topic.id}><a className="row-title" href={topicUrl(topic.id)}>{topic.name}</a>{skillId && <a href={lessonUrl({ topicId: topic.id, skillId })} aria-label={`Resume ${topic.name}`}>Resume</a>}</li>;
        })}
      </ul>}
    </section>
    {home.connected ? <section className="panel" aria-labelledby="start-topic">
      <h2 id="start-topic">Start a topic</h2>
      <div className="actions suggestions" aria-label="Suggested topics">
        {suggestions.filter(suggestion => !home.topics.some(topic => topic.name.toLowerCase() === suggestion.toLowerCase())).map(suggestion => <button key={suggestion} type="button" className="button secondary" onClick={() => create(suggestion)} disabled={sending}>{suggestion}</button>)}
      </div>
      <form className="form-stack" onSubmit={event => { event.preventDefault(); create(name); }}>
        <label htmlFor="topic-name">Or name your own topic</label>
        <div className="field-row"><input required id="topic-name" maxLength={80} value={name} onChange={e => setName(e.target.value)} placeholder="e.g. How compilers work" disabled={sending} /><button className="button primary" disabled={sending || !name.trim()}>Create topic</button></div>
      </form>
      {sending && <Status>Building subtopics…</Status>}
      {error && <Problem retry={last ? () => create(last.name) : undefined} label="Retry creation">{error}</Problem>}
    </section> : <ConnectionPrompt back={topics} text="Connect OpenRouter to create a new topic. You can still open your saved topics." />}
  </>;
}

const planJob = (topic: TopicDetail) => topic.plan;
const turnJob = (lesson: Lesson) => lesson.turn;

function TopicPage({ topicId, connected, call, resume, created }: { topicId: string; connected: boolean; call: Request; resume?: string; created?: Topic }) {
  const path = `/topics/${encodeURIComponent(topicId)}`;
  const topic = useWork<TopicDetail>(call, path, planJob);
  const operation = useOperation<{ id: string }, TopicDetail>(call, `${path}/plan`, topic.setValue);
  const usable = topic.value;
  if (!usable) return <>
    <a className="back-link" href={topics}>← Topics</a>
    <PageTitle label="Topic map" title={created?.name ?? 'Topic map'} />
    {topic.error ? <Problem retry={topic.retry}>{topic.error}</Problem> : <Status>{created ? 'Building subtopics…' : 'Opening topic map…'}</Status>}
  </>;
  const { name, skills, plan } = usable;
  const busy = topic.waiting || operation.sending;
  const resumeSkill = skills.find(skill => skill.id === resume);
  function startPlan() {
    void operation.send({ id: crypto.randomUUID() });
  }
  return <>
    <a className="back-link" href={topics}>← Topics</a>
    <PageTitle label="Topic map" title={name} detail={skills.length ? 'Choose what to learn next.' : undefined} aside={skills.length > 0 && <a href={`#/review?${new URLSearchParams({ topicId })}`}>Review this topic</a>} />
    {resumeSkill && <div className="notice"><span>Last lesson · {resumeSkill.name}</span><a href={lessonUrl({ topicId, skillId: resumeSkill.id })}>Resume lesson</a></div>}
    <section className="panel" aria-labelledby="skills-heading">
      <h2 id="skills-heading">Subtopics</h2>
      {busy && <Status>Building subtopics…</Status>}
      {topic.pollError && <Problem retry={topic.retryPoll} label="Check progress">{topic.pollError}</Problem>}
      {operation.error && <Problem retry={connected && operation.last ? () => void operation.send(operation.last!) : undefined} label="Retry building subtopics">{operation.error}</Problem>}
      {plan?.status === 'failed' && !operation.error && !busy && <Problem retry={connected ? startPlan : undefined} label="Retry building subtopics">{plan.error || 'Couldn’t build the subtopics.'}</Problem>}
      {skills.length > 0 ? <ol className="plain-list skills-list">
        {skills.map((skill, index) => <li key={skill.id}>
          <span className="ordinal" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
          <div className="skill-name">
            <a className="row-title" href={lessonUrl({ topicId, skillId: skill.id })}>{skill.name}</a>
            {index === 0 && <span className="muted recommended">Recommended start</span>}
          </div>
          <span className={`badge level-${skill.level.toLowerCase()}`}>{skill.level}</span>
        </li>)}
      </ol> : !busy && !operation.error && !plan && <>
        <p className="muted">This topic doesn’t have subtopics yet.</p>
        {connected && <button className="button primary" onClick={startPlan}>Build subtopics</button>}
      </>}
    </section>
    {!connected && <ConnectionPrompt back={topicUrl(topicId)} />}
  </>;
}

function LessonPage({ thread, source, connected, call, markResume }: { thread: Thread; source?: Source; connected: boolean; call: Request; markResume: (thread: Thread) => void }) {
  const { topicId, skillId } = thread;
  const topicPath = `/topics/${encodeURIComponent(topicId)}`;
  const path = `${topicPath}/skills/${encodeURIComponent(skillId)}`;
  const info = useResource<TopicDetail>(call, topicPath);
  const lesson = useWork<Lesson>(call, path, turnJob);
  const [answer, setAnswer] = useState('');
  const [conflict, setConflict] = useState(false);
  const callTurn: Request = async <T,>(url: string, init?: RequestInit) => {
    try {
      return await call<T>(url, init);
    } catch (cause) {
      setConflict(cause instanceof ApiError && cause.status === 409);
      throw cause;
    }
  };
  const operation = useOperation<TurnInput, Lesson>(callTurn, path, (result, input) => {
    lesson.setValue(result);
    if (input.kind === 'answer') setAnswer('');
  });
  const { value } = lesson;
  const started = value?.started ?? false;
  const placement = value?.placement;
  const question = placement?.status === 'active' ? placement.question : null;
  const assessmentHeading = useRef<HTMLHeadingElement>(null);
  const busy = operation.sending || lesson.waiting;
  const resumable = started || !!placement || lesson.waiting;
  const sourceId = source?.id;
  const sourceKind = source?.kind;
  const fallbackSource = source?.fallback;
  const ready = value !== null && info.value !== null;
  const showHistory = started || !!sourceId;
  const showResult = placement?.status === 'complete' && !busy;
  const [missingSource, setMissingSource] = useState(false);
  useEffect(() => {
    if (!sourceId && resumable) markResume({ topicId, skillId });
  }, [resumable, sourceId, topicId, skillId, markResume]);
  useEffect(() => {
    if (ready && !sourceId) assessmentHeading.current?.focus();
  }, [ready, sourceId, question?.id, showResult]);
  useEffect(() => {
    if (!sourceId || !ready || !showHistory) { setMissingSource(false); return; }
    const target = document.getElementById(`${sourceKind === 'review' ? 'saved' : 'message'}-${sourceId}`)
      ?? (fallbackSource ? document.getElementById(`message-${fallbackSource}`) : null);
    setMissingSource(!target);
    if (!target) return;
    const frame = window.requestAnimationFrame(() => {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'center' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [sourceId, sourceKind, fallbackSource, ready, showHistory]);
  const skill = info.value?.skills.find(item => item.id === skillId);
  if (!ready || !value || !skill) return <>
    <a className="back-link" href={topicUrl(topicId)}>← Topic map</a>
    <PageTitle label="Learn" title="Lesson" />
    {info.error ? <Problem retry={info.retry}>{info.error}</Problem> : lesson.error ? <Problem retry={lesson.retry}>{lesson.error}</Problem> : ready ? <Problem>This skill isn’t on the topic map.</Problem> : <Status>Opening lesson…</Status>}
  </>;
  const prior = operation.last;
  const failed = value.turn?.status === 'failed' && !operation.error && !busy;
  const retry = conflict ? () => window.location.reload() : prior && (prior.kind === 'choice' || connected) ? () => sendTurn(prior) : undefined;
  const title = <PageTitle label={!started && (placement || (busy && prior?.kind === 'start' && prior.placement)) ? 'Assessment' : 'Lesson'} title={skill.name} />;
  const back = <a className="back-link" href={topicUrl(topicId)}>← {info.value?.name || 'Topic map'}</a>;
  const connect = <ConnectionPrompt back={lessonUrl(thread, source)} text={started
    ? 'Connect OpenRouter to continue with the tutor. Lesson history and saved reviews are still available.'
    : placement?.status === 'complete' ? 'Connect OpenRouter to start the lesson.' : 'Connect OpenRouter to generate an assessment or start the lesson.'} />;
  const history = showHistory && value.messages.length > 0 && <ol className="plain-list transcript" aria-label="Lesson history" aria-live="polite" aria-relevant="additions">
    {value.messages.map(message => <li key={message.id} id={`message-${message.id}`} tabIndex={-1} className={`message ${message.role}`}>
      <p className="eyebrow">{message.role === 'learner' ? 'You' : 'Tutor'}</p>
      <div className="message-text">{message.text}</div>
    </li>)}
  </ol>;
  const saved = showHistory && (started || value.saved.length > 0) && <section className="panel saved-panel" aria-labelledby="saved-heading">
    <h2 id="saved-heading">Saved for review</h2>
    {value.saved.length === 0 ? <p className="muted">No prompts saved yet. They’ll appear here as you cover ideas worth revisiting.</p> : <ul className="plain-list saved-list">{value.saved.map(item => <li id={`saved-${item.id}`} tabIndex={-1} key={item.id}>
      <a href={lessonUrl(thread, { kind: 'review', id: item.id })}>{item.prompt}</a>
    </li>)}</ul>}
  </section>;
  const missing = showHistory && missingSource && <div className="notice" role="status">That source is no longer visible. The rest of the lesson is below.</div>;
  const errors = <>
    {lesson.pollError && <Problem retry={lesson.retryPoll} label="Check progress">{lesson.pollError}</Problem>}
    {operation.error && <Problem retry={retry} label={conflict ? 'Refresh lesson' : prior?.kind === 'choice' ? 'Retry answer' : 'Retry turn'}>{operation.error}</Problem>}
    {failed && <Problem retry={started && connected && prior ? () => sendTurn({ ...prior, id: crypto.randomUUID() }) : undefined} label="Retry turn">{value.turn?.error || 'The tutor couldn’t finish this turn.'}</Problem>}
  </>;
  function sendTurn(input: TurnInput) {
    markResume({ topicId, skillId });
    void operation.send(input);
  }
  function start(placement: boolean) {
    sendTurn({ id: crypto.randomUUID(), kind: 'start', placement });
  }
  function submitAnswer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (answer.trim()) sendTurn({ id: crypto.randomUUID(), kind: 'answer', text: answer.trim() });
  }
  if (!started && sourceId) return <>
    {back}
    <PageTitle label="Lesson history" title={skill.name} />
    {missing}
    {history}
    {saved}
    <a className="button secondary" href={lessonUrl(thread)}>Open lesson</a>
  </>;
  if (!started) return <>
    {!placement && !busy && back}
    {title}
    {question && placement?.status === 'active' ? <section className="assessment" aria-labelledby="assessment-question" aria-busy={busy}>
      <p className="assessment-progress" id="assessment-progress">Question {placement.number} of {placement.total}</p>
      <h2 className="assessment-heading" id="assessment-question" aria-describedby="assessment-progress" ref={assessmentHeading} tabIndex={-1}>{question.text}</h2>
      <ul className="plain-list assessment-options">
        {question.options.map((text, option) => <li key={option}>
          <button type="button" className="button secondary" disabled={busy || !!operation.error} onClick={() => sendTurn({ id: crypto.randomUUID(), kind: 'choice', questionId: question.id, option })}>{text}</button>
        </li>)}
      </ul>
      {errors}
    </section> : busy ? <>
      <Status>{prior?.kind === 'start' ? prior.placement ? 'Preparing assessment…' : 'Starting lesson…' : 'Getting ready…'}</Status>
      {errors}
    </> : placement?.status === 'complete' ? <section className="assessment" aria-labelledby="assessment-result">
      <h2 className="assessment-heading" id="assessment-result" ref={assessmentHeading} tabIndex={-1}>Assessment complete</h2>
      <p>{placement.correct} of {placement.total} correct</p>
      {errors}
      {!connected ? connect : !operation.error && <button className="button primary" onClick={() => start(false)}>Start lesson</button>}
    </section> : <>
      {errors}
      {!connected ? connect : !operation.error && <section className="assessment" aria-labelledby="placement-heading">
        <h2 id="placement-heading">Start where you are</h2>
        <p>Try three multiple-choice questions, or skip straight to the lesson.</p>
        <div className="actions">
          <button className="button primary" onClick={() => start(true)}>{failed && prior?.kind === 'start' && prior.placement ? 'Retry assessment' : 'Start assessment'}</button>
          <button className="text-button" onClick={() => start(false)}>Skip</button>
        </div>
      </section>}
    </>}
  </>;
  return <>
    {back}
    {title}
    {missing}
    {history}
    {busy && <Status>The tutor is working…</Status>}
    {errors}
    {!connected ? connect : !operation.error && <section className="panel reply-panel" aria-labelledby="reply-heading">
      <h2 id="reply-heading">Your turn</h2>
      <form className="form-stack" onSubmit={submitAnswer}>
        <label htmlFor="lesson-answer">Your answer or question</label>
        <textarea id="lesson-answer" rows={3} value={answer} onChange={e => setAnswer(e.target.value)} disabled={busy} placeholder="Write what you think, or ask a question…" />
        <div className="actions"><button className="button primary" disabled={busy || !answer.trim()}>Send answer</button></div>
      </form>
      <div className="actions help-actions" aria-label="Tutor help">
        {([['hint', 'Hint'], ['tell', 'Just tell me']] as const).map(([kind, label]) => <button key={kind} type="button" className="button secondary" disabled={busy} onClick={() => sendTurn({ id: crypto.randomUUID(), kind })}>{label}</button>)}
      </div>
    </section>}
    {saved}
  </>;
}

function ReviewPage({ topicId, topic, call, queue, refreshHome }: { topicId?: string; topic?: Topic; call: Request; queue: RatingQueue; refreshHome: () => void }) {
  const [excluded] = useState(queue.cardIds);
  const path = topicId ? `/review?${new URLSearchParams({ topicId })}` : '/review';
  const batch = useResource<ReviewCard[]>(call, path);
  const [index, setIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [flagging, setFlagging] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const handled = useRef<string | null>(null);
  const nextPrompt = useRef<HTMLHeadingElement>(null);
  const cards = excluded.size ? batch.value?.filter(card => !excluded.has(card.id)) : batch.value;
  const card = cards?.[index];
  useEffect(() => {
    if (index > 0) nextPrompt.current?.focus({ preventScroll: true });
  }, [index]);
  function advance() {
    setRevealed(false);
    setIndex(n => n + 1);
  }
  function rate(rating: Rating) {
    if (!card || handled.current === card.id) return;
    setError('');
    setNote('');
    const saved = queue.enqueue({ id: crypto.randomUUID(), cardId: card.id, revision: card.revision, rating });
    if (!saved) { setError('Couldn’t save this rating on this device. It hasn’t been submitted.'); return; }
    handled.current = card.id;
    advance();
  }
  async function flag() {
    if (!card || handled.current === card.id) return;
    handled.current = card.id;
    setFlagging(true);
    setError('');
    setNote('');
    try {
      await call(`/review/${encodeURIComponent(card.id)}/flag`, action('POST'));
      setNote('Question flagged and removed from this batch.');
      advance();
      refreshHome();
    } catch (cause) {
      handled.current = null;
      setError(describe(cause, 'Couldn’t flag this question. Try again.'));
    } finally {
      setFlagging(false);
    }
  }
  const back = topicId ? topicUrl(topicId) : today;
  return <>
    <a className="back-link" href={back}>{topicId ? '← Topic map' : '← Today'}</a>
    <PageTitle label={topic?.name || 'Practice'} title="Quick review" aside={card && <span className="eyebrow" aria-live="polite">{index + 1} / {cards?.length}</span>} />
    {note && <div className="notice" role="status">{note}</div>}
    {error && <Problem>{error}</Problem>}
    {!cards ? batch.error ? <Problem retry={batch.retry}>{batch.error}</Problem> : <Status>Loading due questions…</Status> : !card ? <section className="panel featured">
      <h2 ref={nextPrompt} tabIndex={-1}>{index ? 'Review complete' : 'Nothing due'}</h2>
      <p>{index ? 'That’s the end of this batch. You can come back whenever you’re ready.' : 'There are no questions to review right now.'}</p>
      <a className="button primary" href={back}>{topicId ? 'Back to topic' : 'Back to Today'}</a>
    </section> : <section className="panel featured review-card" key={card.id} data-testid="review-card">
      <p className="eyebrow">{card.topicName}</p>
      <h2 className="question" tabIndex={-1} ref={nextPrompt}>{card.prompt}</h2>
      {!revealed ? <>
        <p className="muted">Think of your answer before you reveal it.</p>
        <button className="button primary" onClick={() => setRevealed(true)} disabled={flagging}>Reveal answer</button>
      </> : <>
        <div className="revealed" aria-live="polite"><p className="eyebrow">Answer</p><div className="message-text">{card.answer}</div></div>
        <p className="rating-label">How did it go?</p>
        <div className="rating-actions" aria-label="Rate this answer">
          <button className="button secondary" disabled={flagging} onClick={() => rate('again')}>Again</button>
          <button className="button secondary" disabled={flagging} onClick={() => rate('hard')}>Hard</button>
          <button className="button primary" disabled={flagging} onClick={() => rate('good')}>Got it</button>
        </div>
      </>}
      <footer className="review-footer">
        <button className="text-button" disabled={flagging} onClick={() => void flag()}>{flagging ? 'Flagging…' : 'Flag question'}</button>
        <a href={lessonUrl(card, { kind: 'review', id: card.id, fallback: card.sourceId })}>Lesson source</a>
      </footer>
    </section>}
    {card && <a className="done-link" href={back}>Done for now</a>}
  </>;
}

function SearchPage({ q, call }: { q: string; call: Request }) {
  const [input, setInput] = useState(q);
  const search = useResource<SearchHit[]>(call, q ? `/search?${new URLSearchParams({ q })}` : null);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = input.trim();
    const target = query ? `#/search?${new URLSearchParams({ q: query })}` : '#/search';
    if (query && window.location.hash === target) search.retry();
    else window.location.hash = target;
  }
  return <>
    <PageTitle label="Return" title="Search" detail="Find a saved prompt or a moment from an earlier lesson." />
    <section className="panel">
      <form className="form-stack" role="search" onSubmit={submit}>
        <label htmlFor="search-query">Search your study history</label>
        <div className="field-row"><input id="search-query" type="search" value={input} onChange={e => setInput(e.target.value)} placeholder="e.g. copy-on-write" /><button className="button primary">Search</button></div>
      </form>
    </section>
    {q && <section className="panel" aria-labelledby="results-heading">
      <h2 id="results-heading">Results</h2>
      {search.error ? <Problem retry={search.retry}>{search.error}</Problem> : !search.value ? <Status>Searching…</Status> : !search.value.length ? <p>No results for “{q}”. Try a different keyword.</p> : <ul className="plain-list results">
        {search.value.map(hit => <li key={`${hit.kind}-${hit.id}`}>
          <p className="eyebrow">{hit.kind === 'review' ? 'Saved prompt' : 'Lesson'}</p>
          <a className="row-title" href={lessonUrl(hit, hit.kind === 'review' ? { kind: 'review', id: hit.id, fallback: hit.sourceId } : { kind: 'lesson', id: hit.sourceId })}>{hit.title}</a>
          <p>{hit.excerpt}</p>
        </li>)}
      </ul>}
    </section>}
  </>;
}

function SettingsPage({ connected, call, back, connection, onProvider, signOut }: { connected: boolean; call: Request; back?: string; connection?: ConnectionResult; onProvider: (connected: boolean) => void; signOut: () => void }) {
  const [busy, setBusy] = useState<'connect' | 'remove' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  async function change(remove: boolean) {
    if (busy) return;
    setBusy(remove ? 'remove' : 'connect');
    setError('');
    setNotice('');
    try {
      if (remove) {
        await call('/provider', action('DELETE'));
        onProvider(false);
        setNotice('OpenRouter disconnected.');
        window.history.replaceState(null, '', back ? `${settings}?${new URLSearchParams({ back })}` : settings);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      } else {
        const { url } = await call<{ url: string }>('/provider/authorize', action('POST', { back }));
        window.location.assign(url);
      }
    } catch (cause) {
      setError(describe(cause, 'Couldn’t update your OpenRouter connection. Try again.'));
    } finally {
      setBusy(null);
    }
  }
  return <>
    <PageTitle label="Study desk" title="Settings" />
    <section className="panel" aria-labelledby="provider-heading">
      <div className="settings-heading"><h2 id="provider-heading">OpenRouter</h2><span className={`badge ${connected ? 'level-independent' : ''}`}>{connected ? 'Connected' : 'Not connected'}</span></div>
      <p>Authorize Sneakstudy on OpenRouter to use your credits for new lessons. Search and saved reviews work without a connection.</p>
      <div className="actions">
        <button className="button primary" disabled={!!busy} onClick={() => void change(false)}>{busy === 'connect' ? 'Opening OpenRouter…' : connected ? 'Reconnect OpenRouter' : 'Connect OpenRouter'}</button>
        {connected && <button className="button secondary" disabled={!!busy} onClick={() => void change(true)}>{busy === 'remove' ? 'Disconnecting…' : 'Disconnect'}</button>}
      </div>
      {notice && <div className="notice" role="status">{notice}</div>}
      {!notice && connection === 'connected' && connected && <div className="notice" role="status">OpenRouter connected.</div>}
      {!notice && connection === 'cancelled' && <div className="notice" role="status">OpenRouter authorization was cancelled.</div>}
      {!notice && connection === 'failed' && <Problem>Couldn’t connect OpenRouter. Start a new authorization and try again.</Problem>}
      {connected && <p className="muted">Disconnecting removes the key here. You can revoke it on <a href="https://openrouter.ai/settings/keys" rel="noreferrer">OpenRouter</a>.</p>}
      {error && <Problem>{error}</Problem>}
      {back && <a className="done-link" href={back}>Back to studying</a>}
    </section>
    <section className="panel" aria-labelledby="account-heading">
      <h2 id="account-heading">Session</h2>
      <p>Sign out when you’re done on this device.</p>
      <button className="button secondary" onClick={signOut}>Sign out</button>
    </section>
  </>;
}

createRoot(document.getElementById('root')!).render(<App />);
