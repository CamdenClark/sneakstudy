import { createRemoteJWKSet, jwtVerify, type RemoteJWKSet } from 'jose';
import { z } from 'zod';
import { ApiError } from './http';

export const ACCESS_JWT_HEADER = 'cf-access-jwt-assertion';

const accessIssuer = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
let remoteKeys: { issuer: string; verifyKey: RemoteJWKSet } | undefined;

type AccessConfig = {
  ACCESS_ISSUER?: string;
  ACCESS_AUDIENCE?: string;
  ACCESS_EMAIL?: string;
};

export async function requireAccess(request: Request, config: AccessConfig) {
  const { ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, ACCESS_EMAIL } = config;
  const owner = ACCESS_EMAIL?.trim().toLowerCase();
  if (!issuer || issuer.trim() !== issuer || !accessIssuer.test(issuer)
    || !audience || audience.trim() !== audience || !owner || !z.regexes.email.test(owner)) {
    throw new ApiError(503, 'Cloudflare Access is not configured.');
  }

  const assertion = request.headers.get(ACCESS_JWT_HEADER);
  if (!assertion) throw new ApiError(401, 'Sign in to Sneakstudy.');

  if (remoteKeys?.issuer !== issuer) {
    remoteKeys = { issuer, verifyKey: createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`)) };
  }
  const { payload } = await jwtVerify(assertion, remoteKeys.verifyKey, {
    issuer,
    audience,
    algorithms: ['RS256'],
    requiredClaims: ['exp'],
  }).catch(() => {
    throw new ApiError(403, 'Cloudflare Access did not authorize this request.');
  });

  if (typeof payload.email !== 'string' || payload.email.trim().toLowerCase() !== owner) {
    throw new ApiError(403, 'This account does not have access to Sneakstudy.');
  }
}
