import { requireAccess } from './auth';
import { ApiError, json } from './http';
import { Learner, type Env } from './learner';

export { Learner };
export { DreamWorkflow } from './dream';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api' && !url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    try {
      if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers.get('origin') !== url.origin) {
        throw new ApiError(403, 'This request must come from Sneakstudy.');
      }
      await requireAccess(request, env);
      return await env.LEARNER.getByName('camden').fetch(request);
    } catch (error) {
      if (error instanceof ApiError) return json({ error: error.message }, error.status);
      console.error('Sneakstudy Worker request failed:', error instanceof Error ? error.name : 'unknown');
      return json({ error: 'Something went wrong. Try again.' }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
