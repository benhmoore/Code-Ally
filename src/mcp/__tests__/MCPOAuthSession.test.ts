import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike } from '@modelcontextprotocol/client';
import { MCPOAuthSession } from '../MCPOAuthSession.js';

describe('refreshing a token', () => {
  /** The refresh tokens the server was sent. Each is good for one use. */
  let spent: string[];
  let good: string;
  let send: FetchLike;
  const refresh = async (token: string) => {
    const response = await send('https://auth.test/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token }) });
    return response.ok ? await response.json() as { access_token: string; refresh_token: string } : response.status;
  };
  const call = async (token: string) => (await send('https://mcp.test/', { headers: { Authorization: `Bearer ${token}` } })).status;

  beforeEach(() => {
    spent = [];
    good = 'access-0';
    send = new MCPOAuthSession('demo', { transport: 'http', url: 'https://mcp.test/' }, {} as never, vi.fn()).shareRefreshes(async (_url, init) => {
      if (!(init?.body instanceof URLSearchParams)) {
        return new Response('', { status: new Headers(init?.headers).get('authorization') === `Bearer ${good}` ? 200 : 401 });
      }
      const token = init.body.get('refresh_token')!;
      if (token !== `refresh-${spent.length}`) return new Response('', { status: 400 });
      spent.push(token);
      good = `access-${spent.length}`;
      return Response.json({ access_token: good, refresh_token: `refresh-${spent.length}` });
    });
  });

  it('is done once for the calls that were refused together, however late one of them is', async () => {
    const issued = { access_token: 'access-1', refresh_token: 'refresh-1' };
    expect(await Promise.all([refresh('refresh-0'), refresh('refresh-0')])).toEqual([issued, issued]);
    // Before the new tokens were saved, and after.
    expect(await refresh('refresh-0')).toEqual(issued);
    expect(await refresh('refresh-1')).toEqual(issued);
    expect(spent).toEqual(['refresh-0']);
  });

  it('is done again once the new token is refused, but not when an old one is', async () => {
    await refresh('refresh-0');
    expect(await call('access-0')).toBe(401);
    await refresh('refresh-1');
    expect(spent).toHaveLength(1);
    good = 'none';
    expect(await call('access-1')).toBe(401);
    expect(await refresh('refresh-1')).toEqual({ access_token: 'access-2', refresh_token: 'refresh-2' });
  });

  it('can be tried again after it failed', async () => {
    expect(await refresh('unknown')).toBe(400);
    expect(await refresh('refresh-0')).toMatchObject({ access_token: 'access-1' });
  });
});
