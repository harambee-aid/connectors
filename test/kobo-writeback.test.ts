import { describe, expect, it } from 'vitest';
import { KoboWriteError, KoboWriteback } from '../src/kobo/writeback.js';

const TOKEN = 'secret-token';
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const noSleep = async (_ms: number) => {};

interface Call {
  url: URL;
  method: string | undefined;
  headers: Headers;
  body: { payload: { submission_ids: number[]; 'validation_status.uid': string } };
}

function setup(
  handler: (call: Call) => Response = () => new Response('{"detail":"ok"}'),
  sleep = noSleep,
) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const call: Call = {
      url: new URL(String(input)),
      method: init.method,
      headers: new Headers(init.headers),
      body: JSON.parse(init.body as string),
    };
    calls.push(call);
    return handler(call);
  };
  const kobo = new KoboWriteback({
    server: 'https://kf.kobotoolbox.org',
    assetUid: 'aAbC123',
    token: TOKEN,
    batchSize: 2,
    fetchImpl,
    sleep,
  });
  return { kobo, calls };
}

describe('KoboWriteback', () => {
  it('patches the bulk validation endpoint with the token', async () => {
    const { kobo, calls } = setup();
    expect(await kobo.setValidation(['101', '102'], 'approved')).toBe(2);

    const call = calls[0]!;
    expect(call.method).toBe('PATCH');
    expect(call.url.pathname).toBe('/api/v2/assets/aAbC123/data/validation_statuses/');
    expect(call.headers.get('authorization')).toBe(`Token ${TOKEN}`);
    expect(call.body).toEqual({
      payload: { submission_ids: [101, 102], 'validation_status.uid': 'validation_status_approved' },
    });
  });

  it('maps each status to its kobo uid', async () => {
    const { kobo, calls } = setup();
    await kobo.setValidation(['1'], 'on_hold');
    await kobo.setValidation(['1'], 'not_approved');
    expect(calls.map((c) => c.body.payload['validation_status.uid'])).toEqual([
      'validation_status_on_hold',
      'validation_status_not_approved',
    ]);
  });

  it('sends large lists in batches and ignores repeats', async () => {
    const { kobo, calls } = setup();
    const count = await kobo.setValidation(['1', '2', '3', '4', '5', '3'], 'approved');
    expect(count).toBe(5);
    expect(calls.map((c) => c.body.payload.submission_ids)).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('does nothing for an empty list', async () => {
    const { kobo, calls } = setup();
    expect(await kobo.setValidation([], 'approved')).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('checks every id before sending anything', async () => {
    const { kobo, calls } = setup();
    await expect(kobo.setValidation(['1', 'abc'], 'approved')).rejects.toThrow(/not a kobo submission id/);
    expect(calls).toHaveLength(0);
  });

  it('explains failures without leaking the token', async () => {
    const unauthorized = setup(() => new Response('{}', { status: 401 })).kobo;
    const err = (await unauthorized.setValidation(['1'], 'approved').catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(KoboWriteError);
    expect(err.message).toMatch(/rejected the api token/);
    expect(err.message).not.toContain(TOKEN);

    const missing = setup(() => new Response('{}', { status: 404 })).kobo;
    await expect(missing.setValidation(['1'], 'approved')).rejects.toThrow(/asset aAbC123 not found/);

    // 500 retries but eventually throws; use noSleep so the test is fast
    const broken = setup(() => new Response('{}', { status: 500 }), noSleep).kobo;
    await expect(broken.setValidation(['1'], 'approved')).rejects.toThrow(/http 500/);
  });

  it('wraps network failures', async () => {
    const kobo = new KoboWriteback({
      server: 'https://kf.kobotoolbox.org',
      assetUid: 'a',
      token: TOKEN,
      fetchImpl: async () => {
        throw new Error('ECONNRESET');
      },
    });
    await expect(kobo.setValidation(['1'], 'approved')).rejects.toThrow(/cannot reach kobo/);
  });
});

describe('KoboWriteback - dry run', () => {
  it('returns the count without calling fetch', async () => {
    const { kobo, calls } = setup();
    const count = await kobo.setValidation(['10', '20', '30'], 'approved', { dryRun: true });
    expect(count).toBe(3);
    expect(calls).toHaveLength(0);
  });

  it('deduplicates before counting in dry run', async () => {
    const { kobo, calls } = setup();
    const count = await kobo.setValidation(['10', '10', '20'], 'on_hold', { dryRun: true });
    expect(count).toBe(2);
    expect(calls).toHaveLength(0);
  });
});

