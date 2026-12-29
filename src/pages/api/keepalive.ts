import type { APIRoute } from 'astro';
import { timingSafeEqual } from 'node:crypto';
import { CRON_SECRET } from 'astro:env/server';
import { getRedis } from '../../lib/ratelimit';
import { ROBOTS_VALUE } from '../../lib/indexing.mjs';

// Daily keep-alive for the Upstash Redis database, called by Vercel Cron (see vercel.json). Upstash
// marks a database inactive when it sees no activity, and the rate limits then stop working.
//
// - Only answers requests with `Authorization: Bearer <CRON_SECRET>`, which is how Vercel Cron sends it.
// - Runs one cheap write and read of a throwaway key that expires after 60 seconds.
// - Never returns data: every response has an empty body (204 ok, 401 not allowed, 503 Redis problem).
// - Always noindex, never cached, and not linked from the site.
export const prerender = false;

const MIN_SECRET_LENGTH = 16; // Vercel recommends at least 16 characters
const KEY = 'zia-portfolio:keepalive';
const REDIS_TIMEOUT_MS = 10_000;

const respond = (status: number) =>
  new Response(null, { status, headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': ROBOTS_VALUE } });

function secretIsUsable(): boolean {
  return typeof CRON_SECRET === 'string' && CRON_SECRET.length >= MIN_SECRET_LENGTH;
}

/** Constant-time comparison of the Authorization header with "Bearer <CRON_SECRET>". */
function authorized(header: string | null): boolean {
  if (!secretIsUsable() || !header) return false;
  const expected = Buffer.from(`Bearer ${CRON_SECRET}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('redis timeout')), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export const GET: APIRoute = async ({ request }) => {
  if (!authorized(request.headers.get('authorization'))) {
    // The caller learns nothing; the owner sees the cause in the Vercel logs.
    if (!secretIsUsable()) console.error(`keepalive: CRON_SECRET is missing or shorter than ${MIN_SECRET_LENGTH} characters; refusing all requests`);
    return respond(401);
  }

  const redis = getRedis();
  if (!redis) {
    console.error('keepalive: no Upstash Redis is configured');
    return respond(503);
  }

  try {
    await withTimeout(
      (async () => {
        await redis.set(KEY, String(Date.now()), { ex: 60 });
        await redis.get(KEY);
      })(),
      REDIS_TIMEOUT_MS,
    );
    return respond(204);
  } catch (err) {
    console.error('keepalive: Redis command failed:', err instanceof Error ? err.message : 'unknown error');
    return respond(503);
  }
};

// Anything but GET is refused.
export const ALL: APIRoute = () => respond(405);
