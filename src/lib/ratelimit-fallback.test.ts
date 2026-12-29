// Redis outage behaviour in production: never fail open, and never go fully dark.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  limit: vi.fn(),
  incr: vi.fn(),
  expire: vi.fn(),
  configured: true,
}));

vi.mock('astro:env/server', () => ({
  get UPSTASH_REDIS_REST_URL() { return m.configured ? 'http://fake' : undefined; },
  get UPSTASH_REDIS_REST_TOKEN() { return m.configured ? 'tok' : undefined; },
  KV_REST_API_URL: undefined,
  KV_REST_API_TOKEN: undefined,
}));
vi.mock('@upstash/redis', () => ({
  Redis: class { incr = m.incr; expire = m.expire; },
}));
vi.mock('@upstash/ratelimit', () => {
  class Ratelimit {
    static slidingWindow = () => ({});
    static opts: unknown[] = [];
    constructor(o: unknown) { Ratelimit.opts.push(o); }
    limit = m.limit;
  }
  return { Ratelimit };
});

import { Ratelimit } from '@upstash/ratelimit';
import {
  REDIS_RETRY_AFTER_MS, REDIS_TIMEOUT_MS, check, memoryAllow, resetFallbackState, underDailyCap,
} from './ratelimit';

const chk = [{ name: 'contact', requests: 5, window: '1 h' as const, fallback: { requests: 2, window: '1 h' as const } }];
const hang = () => new Promise(() => {});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('PROD', true);
  resetFallbackState();
  m.configured = true;
  m.limit.mockReset().mockResolvedValue({ success: true });
  m.incr.mockReset().mockResolvedValue(1);
  m.expire.mockReset().mockResolvedValue(1);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('check() with Redis down', () => {
  it('disables the library timeout that fails open', async () => {
    await check(chk, 'a');
    expect((Ratelimit as unknown as { opts: { timeout?: number }[] }).opts.every((o) => o.timeout === 0)).toBe(true);
  });

  it('a hanging Redis is cut off at our timeout and falls back to the per-instance limit, not "allow all"', async () => {
    m.limit.mockImplementation(hang);
    const first = check(chk, 'ip1');
    await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS + 1);
    expect(await first).toBe('ok'); // 1st of 2 allowed by the fallback
    expect(await check(chk, 'ip1')).toBe('ok'); // 2nd
    expect(await check(chk, 'ip1')).toBe('limited'); // 3rd is stopped
    expect(await check(chk, 'ip2')).toBe('ok'); // other IPs have their own budget
  });

  it('after one failure, later requests skip Redis (no repeated 3 s waits) until the retry window passes', async () => {
    m.limit.mockRejectedValue(new Error('boom'));
    await check(chk, 'x');
    m.limit.mockClear();
    await check(chk, 'y');
    expect(m.limit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(REDIS_RETRY_AFTER_MS + 1);
    m.limit.mockResolvedValue({ success: false });
    expect(await check(chk, 'z')).toBe('limited');
    expect(m.limit).toHaveBeenCalledTimes(1);
  });

  it('a check with no fallback is "unavailable" during an outage', async () => {
    m.limit.mockRejectedValue(new Error('boom'));
    expect(await check([{ name: 'n', requests: 1, window: '1 h' }], 'a')).toBe('unavailable');
  });

  it('Redis not configured in production is still "unavailable"', async () => {
    m.configured = false;
    // getRedis caches its result, so reload the module with the env unset.
    vi.resetModules();
    const fresh = await import('./ratelimit');
    expect(await fresh.check(chk, 'a')).toBe('unavailable');
    expect(await fresh.underDailyCap('chat', 300, 30)).toBe('unavailable');
  });

  it('healthy Redis is unaffected and the fallback is not used', async () => {
    for (let i = 0; i < 10; i++) expect(await check(chk, 'a')).toBe('ok');
    m.limit.mockResolvedValue({ success: false });
    expect(await check(chk, 'a')).toBe('limited');
  });
});

describe('underDailyCap()', () => {
  it('hang -> per-instance cap, then limited', async () => {
    m.incr.mockImplementation(hang);
    const p = underDailyCap('chat', 300, 2);
    await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_MS + 1);
    expect(await p).toBe('ok');
    expect(await underDailyCap('chat', 300, 2)).toBe('ok');
    expect(await underDailyCap('chat', 300, 2)).toBe('limited');
  });
  it('error with no fallback cap -> unavailable', async () => {
    m.incr.mockRejectedValue(new Error('x'));
    expect(await underDailyCap('chat', 300)).toBe('unavailable');
  });
  it('normal operation still enforces the global cap', async () => {
    m.incr.mockResolvedValue(301);
    expect(await underDailyCap('chat', 300, 30)).toBe('limited');
  });
});

describe('memoryAllow()', () => {
  it('slides: allowed again once the window has passed', () => {
    expect(memoryAllow('k', 1, 1000, 0)).toBe(true);
    expect(memoryAllow('k', 1, 1000, 500)).toBe(false);
    expect(memoryAllow('k', 1, 1000, 1001)).toBe(true);
  });
  it('memory stays bounded under a flood of distinct keys', () => {
    for (let i = 0; i < 20000; i++) memoryAllow(`ip${i}`, 1, 60_000, 0);
    expect(memoryAllow('ip19999', 1, 60_000, 1)).toBe(false); // newest keys survive
  });
});

describe('dev', () => {
  it('without PROD a Redis failure still allows (local dev)', async () => {
    vi.resetModules();
    vi.stubEnv('PROD', false);
    const fresh = await import('./ratelimit');
    m.limit.mockRejectedValue(new Error('x'));
    expect(await fresh.check(chk, 'a')).toBe('ok');
  });
});
