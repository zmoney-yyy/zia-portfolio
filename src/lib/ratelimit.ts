import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import {
  UPSTASH_REDIS_REST_URL,
  UPSTASH_REDIS_REST_TOKEN,
  KV_REST_API_URL,
  KV_REST_API_TOKEN,
} from 'astro:env/server';

let redis: Redis | null | undefined;

/** Upstash via the Vercel Marketplace sets either the UPSTASH_* or the KV_* pair. */
export function getRedis(): Redis | null {
  if (redis !== undefined) return redis;
  const url = UPSTASH_REDIS_REST_URL || KV_REST_API_URL;
  const token = UPSTASH_REDIS_REST_TOKEN || KV_REST_API_TOKEN;
  redis = url && token ? new Redis({ url, token }) : null;
  return redis;
}

/** Local dev without Redis is allowed. In production a missing limiter fails closed. */
export const limiterRequired = (): boolean => import.meta.env.PROD;

const cache = new Map<string, Ratelimit>();

export function limiter(
  name: string,
  requests: number,
  window: `${number} ${'s' | 'm' | 'h' | 'd'}`,
): Ratelimit | null {
  const r = getRedis();
  if (!r) return null;
  const key = `${name}:${requests}:${window}`;
  let l = cache.get(key);
  if (!l) {
    l = new Ratelimit({
      redis: r,
      limiter: Ratelimit.slidingWindow(requests, window),
      prefix: `zia-portfolio:${name}`,
      analytics: false,
      // 0 turns off the library's own timeout, which resolves "success" (fail OPEN) after 5 s.
      // We apply our own timeout below and fall back to the in-memory limiter instead.
      timeout: 0,
    });
    cache.set(key, l);
  }
  return l;
}

export type LimitOutcome = 'ok' | 'limited' | 'unavailable';
type Window = `${number} ${'s' | 'm' | 'h' | 'd'}`;

/** How long we wait for Redis before treating it as down. */
export const REDIS_TIMEOUT_MS = 3000;
/** After a Redis failure this instance skips Redis for a while, so visitors don't each wait the timeout. */
export const REDIS_RETRY_AFTER_MS = 30_000;
const MAX_FALLBACK_KEYS = 5000;

let redisDownUntil = 0;
const hits = new Map<string, number[]>();

/** Test hook: forget the outage state and the in-memory counters. */
export function resetFallbackState(): void {
  redisDownUntil = 0;
  hits.clear();
}

function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('redis timeout')), REDIS_TIMEOUT_MS);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Best-effort limiter that lives in this instance's memory. It only runs while Redis is down or
 * slow. Serverless instances multiply and restart, so it is a brake, not a guarantee: the numbers
 * in config.ts are deliberately tight. Returns true if the hit is allowed.
 */
export function memoryAllow(key: string, requests: number, windowMs: number, now = Date.now()): boolean {
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= requests) {
    hits.set(key, recent);
    return false;
  }
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > MAX_FALLBACK_KEYS) {
    // Drop the oldest-inserted keys so a flood of distinct IPs can't grow memory without bound.
    for (const k of hits.keys()) {
      if (hits.size <= MAX_FALLBACK_KEYS * 0.8) break;
      if (k !== key) hits.delete(k);
    }
  }
  return true;
}

const WINDOW_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
export function windowMs(w: Window): number {
  const [n, unit] = w.split(' ') as [string, keyof typeof WINDOW_MS];
  return Number(n) * WINDOW_MS[unit];
}

export type LimitCheck = {
  name: string;
  requests: number;
  window: Window;
  /** Per-instance limit used while Redis is down or slow. Without one, an outage means "unavailable". */
  fallback?: { requests: number; window: Window };
};

function useFallback(c: LimitCheck, id: string): LimitOutcome {
  if (!c.fallback) return 'unavailable';
  return memoryAllow(`${c.name}:${id}`, c.fallback.requests, windowMs(c.fallback.window)) ? 'ok' : 'limited';
}

/** Checks every limiter in order; the first failure wins. `id` is the caller's IP, never logged. */
export async function check(checks: LimitCheck[], id: string): Promise<LimitOutcome> {
  for (const c of checks) {
    const l = limiter(c.name, c.requests, c.window);
    if (!l) {
      if (limiterRequired()) return 'unavailable';
      continue;
    }
    if (Date.now() < redisDownUntil) {
      const out = useFallback(c, id);
      if (out !== 'ok') return out;
      continue;
    }
    try {
      const res = await withTimeout(l.limit(id));
      if (!res.success) return 'limited';
    } catch {
      if (!limiterRequired()) continue;
      redisDownUntil = Date.now() + REDIS_RETRY_AFTER_MS;
      const out = useFallback(c, id);
      if (out !== 'ok') return out;
    }
  }
  return 'ok';
}

/**
 * Global daily request cap (all visitors), a backstop for spend. While Redis is down, each
 * instance counts on its own against `fallbackCap`, so total spend stays bounded.
 */
export async function underDailyCap(name: string, cap: number, fallbackCap?: number): Promise<LimitOutcome> {
  const r = getRedis();
  if (!r) return limiterRequired() ? 'unavailable' : 'ok';
  const day = new Date().toISOString().slice(0, 10);
  const fallback = (): LimitOutcome => {
    if (fallbackCap === undefined) return 'unavailable';
    return memoryAllow(`${name}:daily:${day}`, fallbackCap, WINDOW_MS.d) ? 'ok' : 'limited';
  };
  if (Date.now() < redisDownUntil) return fallback();
  try {
    const key = `zia-portfolio:${name}:daily:${day}`;
    const n = await withTimeout(
      (async () => {
        const count = await r.incr(key);
        if (count === 1) await r.expire(key, 60 * 60 * 48);
        return count;
      })(),
    );
    return n > cap ? 'limited' : 'ok';
  } catch {
    if (!limiterRequired()) return 'ok';
    redisDownUntil = Date.now() + REDIS_RETRY_AFTER_MS;
    return fallback();
  }
}

export function clientId(request: Request, fallback?: string): string {
  const fwd = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return fwd || request.headers.get('x-real-ip') || fallback || 'unknown';
}
