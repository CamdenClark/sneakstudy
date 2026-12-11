import { useCallback, useEffect, useRef, useState } from 'react';
import type { Job, RatingInput } from './shared';

export type Request = <T>(path: string, init?: RequestInit) => Promise<T>;

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class SessionChanged extends Error {}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('Accept', 'application/json');
  if (init?.body) headers.set('Content-Type', 'application/json');
  const res = await fetch(`/api${path}`, { ...init, headers, cache: 'no-store', credentials: 'same-origin', redirect: 'manual' });
  if (res.type === 'opaqueredirect') throw new ApiError(401, 'Sign in to Sneakstudy.');
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    const message = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string' ? body.error : '';
    throw new ApiError(res.status, message || 'The request did not finish. Try again.');
  }
  return res.json() as Promise<T>;
}

export function action(method: 'POST' | 'PUT' | 'DELETE', body?: object): RequestInit {
  return body ? { method, body: JSON.stringify(body) } : { method };
}

export function describe(error: unknown, fallback: string) {
  if (error instanceof SessionChanged) return '';
  if (error instanceof ApiError) return error.message;
  return navigator.onLine ? fallback : 'You’re offline. Reconnect and try again.';
}

export function useResource<T>(call: Request, path: string | null) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const retry = () => {
    setError('');
    setAttempt(n => n + 1);
  };
  useEffect(() => {
    if (path === null) return;
    const abort = new AbortController();
    void call<T>(path, { signal: abort.signal }).then(data => {
      if (!abort.signal.aborted) setValue(data);
    }).catch(cause => {
      if (!abort.signal.aborted) setError(describe(cause, 'Couldn’t refresh this page. Try again.'));
    });
    return () => abort.abort();
  }, [path, call, attempt]);
  return { value, setValue, error, retry };
}

// A successful mutation can start a new polling cycle after the initial read has stopped.
export function useWork<T>(call: Request, path: string, getJob: (value: T) => Job | null) {
  const resource = useResource<T>(call, path);
  const pending = resource.value === null ? null : getJob(resource.value);
  const jobId = pending?.status === 'pending' ? pending.id : null;
  const [failure, setFailure] = useState<{ jobId: string; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const pollError = failure && failure.jobId === jobId ? failure.message : '';
  const retryPoll = useCallback(() => {
    setFailure(null);
    setAttempt(n => n + 1);
  }, []);
  const { setValue } = resource;
  useEffect(() => {
    if (!jobId || pollError) return;
    const abort = new AbortController();
    const poll = async () => {
      try {
        const updated = await call<T>(path, { signal: abort.signal });
        if (abort.signal.aborted) return;
        setValue(updated);
        const next = getJob(updated);
        if (next?.id === jobId && next.status === 'pending') timer = window.setTimeout(poll, 1_000);
      } catch (cause) {
        if (!abort.signal.aborted) setFailure({ jobId, message: describe(cause, 'Couldn’t check progress. Try again.') });
      }
    };
    let timer = window.setTimeout(poll, attempt ? 0 : 900);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [jobId, pollError, attempt, call, path, getJob, setValue]);
  return { ...resource, waiting: jobId !== null, pollError, retryPoll };
}

async function readTurnStream(path: string, id: string, signal: AbortSignal, text: (answer: string) => void, settled: () => void) {
  const response = await fetch(`/api${path}/stream?${new URLSearchParams({ operationId: id })}`, {
    headers: { Accept: 'text/event-stream' }, credentials: 'same-origin', cache: 'no-store', redirect: 'manual', signal,
  });
  if (!response.body) return;
  if (!response.ok || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
    await response.body.cancel();
    return;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done || signal.aborted) return;
      buffer += value;
      for (let boundary = /\r?\n\r?\n/.exec(buffer); boundary; boundary = /\r?\n\r?\n/.exec(buffer)) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        let event = '';
        const data: string[] = [];
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith('event:')) event = line.slice(6).trimStart();
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (event === 'settled') {
          settled();
          return;
        }
        if (event === 'text') {
          const payload: unknown = JSON.parse(data.join('\n'));
          if (payload && typeof payload === 'object' && 'text' in payload && typeof payload.text === 'string') text(payload.text);
        }
      }
    }
  } finally {
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

// Streaming is provisional. The canonical POST/GET flow still works if the
// stream is unsupported, blocked, or interrupted.
export function useTurnStream(path: string, id: string | null, settled: () => void) {
  const [live, setLive] = useState<{ id: string; text: string } | null>(null);
  useEffect(() => {
    if (!id) return;
    const abort = new AbortController();
    void readTurnStream(path, id, abort.signal, text => setLive({ id, text }), settled).catch(() => {});
    return () => abort.abort();
  }, [path, id, settled]);
  return live?.id === id ? live.text : '';
}

export function useOperation<Input extends { id: string }, Result>(call: Request, path: string, accept: (value: Result, input: Input) => void) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [last, setLast] = useState<Input | null>(null);
  const locked = useRef(false);
  const send = useCallback(async (input: Input) => {
    if (locked.current) return;
    locked.current = true;
    setLast(input);
    setSending(true);
    setError('');
    try {
      accept(await call<Result>(path, action('POST', input)), input);
    } catch (cause) {
      setError(describe(cause, 'Couldn’t send the request. Try again.'));
    } finally {
      locked.current = false;
      setSending(false);
    }
  }, [call, path, accept]);
  return { sending, error, last, send };
}

export function useOnline() {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return online;
}

export function readLocal(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeLocal(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Navigation preferences are optional; the rating outbox handles storage failures explicitly.
  }
}

function readQueue(prefix: string): RatingInput[] {
  const pending: RatingInput[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const data = localStorage.getItem(key);
      if (data) pending.push(JSON.parse(data) as RatingInput);
    }
  } catch {
    // Storage may be disabled; submission keeps the current card visible if persistence fails.
  }
  return pending;
}

export interface RatingQueue {
  pending: RatingInput[];
  sending: boolean;
  error: string;
  notice: string;
  enqueue: (input: RatingInput) => boolean;
  flush: () => Promise<void>;
  dismiss: () => void;
  cardIds: () => Set<string>;
}

export function useRatingQueue(account: string, call: Request, refreshHome: () => void): RatingQueue {
  const prefix = `sneakstudy:rating:${encodeURIComponent(account)}:`;
  const [pending, setPending] = useState(() => readQueue(prefix));
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const locked = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const flush = useCallback(async () => {
    if (locked.current || !navigator.onLine || !live.current) return;
    let next = readQueue(prefix)[0];
    if (!next) return;
    locked.current = true;
    setSending(true);
    setError('');
    let changed = false;
    try {
      while (next && live.current) {
        try {
          await call('/review', action('POST', next));
        } catch (cause) {
          if (!(cause instanceof ApiError && cause.status === 409)) throw cause;
          setNotice('Another review already updated a card. Your newer schedule was kept.');
        }
        localStorage.removeItem(prefix + next.id);
        changed = true;
        const queue = readQueue(prefix);
        setPending(queue);
        next = queue[0];
      }
    } catch (cause) {
      setError(describe(cause, 'Couldn’t sync your picks. They’re saved on this device.'));
    } finally {
      locked.current = false;
      setSending(false);
      if (changed && live.current) refreshHome();
    }
  }, [prefix, call, refreshHome]);
  useEffect(() => {
    const retry = () => { void flush(); };
    function update(event: StorageEvent) {
      if (event.key === null || event.key.startsWith(prefix)) setPending(readQueue(prefix));
    }
    window.addEventListener('online', retry);
    window.addEventListener('storage', update);
    retry();
    return () => {
      window.removeEventListener('online', retry);
      window.removeEventListener('storage', update);
    };
  }, [prefix, flush]);
  function enqueue(input: RatingInput) {
    try {
      localStorage.setItem(prefix + input.id, JSON.stringify(input));
    } catch {
      return false;
    }
    setPending(readQueue(prefix));
    void flush();
    return true;
  }
  return {
    pending, sending, error, notice, enqueue, flush,
    dismiss: () => setNotice(''),
    cardIds: () => new Set(readQueue(prefix).map(input => input.cardId)),
  };
}
