import { z } from 'zod';
import { checkInvite, pilotInvites, sessionCookie, sessionFromCookie } from './auth';
import { ApiError, json, readJson } from './http';
import { Learner, sessionHeader, type Env } from './learner';

export { Learner };

const loginBody = z.object({ invite: z.string().trim().max(100) });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api' && !url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    try {
      if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers.get('origin') !== url.origin) {
        throw new ApiError(403, 'This request must come from Sneakstudy.');
      }
      const invites = pilotInvites(env.PILOT_INVITES);
      if (url.pathname === '/api/login' && request.method === 'POST') {
        const { invite } = await readJson(request, loginBody);
        const account = checkInvite(invite, invites);
        if (!account) throw new ApiError(401, 'That pilot invite was not accepted.');
        const token = await env.LEARNER.getByName(account).issueSession();
        return json({ ok: true }, 200, sessionCookie(url, `${account}.${token}`));
      }

      const session = sessionFromCookie(request, url, invites);
      if (!session) throw new ApiError(401, 'Sign in to Sneakstudy.');
      const headers = new Headers(request.headers);
      headers.delete('cookie');
      headers.delete('authorization');
      headers.set(sessionHeader, session.secret);
      return await env.LEARNER.getByName(session.account).fetch(new Request(request, { headers }));
    } catch (error) {
      if (error instanceof ApiError) return json({ error: error.message }, error.status);
      console.error('Sneakstudy Worker request failed:', error instanceof Error ? error.name : 'unknown');
      return json({ error: 'Something went wrong. Try again.' }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
