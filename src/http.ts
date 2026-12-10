import type { ZodType } from 'zod';

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function json(data: unknown, status = 200, cookie?: string): Response {
  const headers = new Headers({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  if (cookie) headers.set('set-cookie', cookie);
  return Response.json(data, { status, headers });
}

export async function readJson<T>(request: Request, schema: ZodType<T>): Promise<T> {
  if (request.headers.get('content-type')?.split(';', 1)[0].trim() !== 'application/json') {
    throw new ApiError(415, 'Send a JSON request.');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new ApiError(400, 'Request data is missing.');
  const decoder = new TextDecoder();
  let raw = '';
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > 16_384) {
      await reader.cancel();
      throw new ApiError(413, 'Request data is too large.');
    }
    raw += decoder.decode(chunk.value, { stream: true });
  }
  raw += decoder.decode();
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new ApiError(400, 'Request data is not valid JSON.');
  }
  const result = schema.safeParse(data);
  if (!result.success) throw new ApiError(400, 'Request data is invalid.');
  return result.data;
}
