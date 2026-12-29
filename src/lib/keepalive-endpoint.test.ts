// Exercises the real /api/keepalive handler with Redis and the secret mocked.
// Lives in src/lib (not src/pages) so Astro doesn't treat it as a route.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const SECRET = 'test-secret-0123456789abcdef-0123'; // fake, 33 characters
const m = vi.hoisted(() => ({
  secret: undefined as string | undefined,
  redis: null as null | { set: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> },
}));

vi.mock('astro:env/server', () => ({
  get CRON_SECRET() {
    return m.secret;
  },
}));
vi.mock('../lib/ratelimit', () => ({ getRedis: () => m.redis }));

import { ALL, GET } from '../pages/api/keepalive';

const call = (headers: Record<string, string> = {}) =>
  GET({ request: new Request('http://x/api/keepalive', { headers }) } as never);
const fakeRedis = () => ({ set: vi.fn().mockResolvedValue('OK'), get: vi.fn().mockResolvedValue('1') });
const auth = (s = SECRET) => ({ authorization: `Bearer ${s}` });

beforeEach(() => {
  m.secret = SECRET;
  m.redis = fakeRedis();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('/api/keepalive', () => {
  it('with the right bearer token: one write and one read of a throwaway key that expires, then an empty 204', async () => {
    const res = await call(auth());
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(m.redis!.set).toHaveBeenCalledTimes(1);
    const [key, , opts] = m.redis!.set.mock.calls[0];
    expect(key).toBe('zia-portfolio:keepalive');
    expect(opts).toEqual({ ex: 60 });
    expect(m.redis!.get).toHaveBeenCalledWith(key);
  });

  it('rejects a missing, wrong, truncated, extended or scheme-less token with 401 and never touches Redis', async () => {
    const bad = [{}, auth('wrong-secret-wrong-secret-wrong-12'), auth(SECRET.slice(0, -1)), auth(SECRET + 'x'), { authorization: SECRET }, { authorization: `bearer ${SECRET}` }, { authorization: '' }];
    for (const headers of bad) {
      const res = await call(headers as Record<string, string>);
      expect(res.status).toBe(401);
      expect(await res.text()).toBe('');
    }
    expect(m.redis!.set).not.toHaveBeenCalled();
    expect(m.redis!.get).not.toHaveBeenCalled();
  });

  it('refuses everything when CRON_SECRET is unset or shorter than 16 characters, even with a matching header', async () => {
    for (const secret of [undefined, '', 'short', 'x'.repeat(15)]) {
      m.secret = secret;
      const res = await call({ authorization: `Bearer ${secret ?? ''}` });
      expect(res.status).toBe(401);
    }
    expect(m.redis!.set).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled(); // the owner sees why in the logs
  });

  it('returns 503 with no body when Redis is not configured', async () => {
    m.redis = null;
    const res = await call(auth());
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('');
  });

  it('returns 503 with no details when Redis fails, and logs only a message (no secret)', async () => {
    m.redis!.set.mockRejectedValue(new Error('upstream exploded'));
    const res = await call(auth());
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('');
    expect(JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls)).not.toContain(SECRET);
  });

  it('every response is empty, never cached, and always noindex', async () => {
    m.redis!.get.mockResolvedValue('SENSITIVE-VALUE');
    const ok = await call(auth());
    const denied = await call();
    m.redis = null;
    const down = await call(auth());
    for (const res of [ok, denied, down]) {
      expect(await res.text()).toBe('');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow, noarchive, nosnippet, noimageindex');
    }
  });

  it('refuses other methods with 405', async () => {
    const res = await ALL({ request: new Request('http://x/api/keepalive', { method: 'POST', headers: auth() }) } as never);
    expect(res.status).toBe(405);
    expect(m.redis!.set).not.toHaveBeenCalled();
  });
});
