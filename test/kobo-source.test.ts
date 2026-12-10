import { describe, expect, it, vi } from 'vitest';
import { KoboSource } from '../src/sources/kobo.js';
import { SourceError } from '../src/sources/source.js';
import type { Submission } from '@harambee-aid/core';

const SERVER = 'https://kf.kobotoolbox.org';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function collect(src: KoboSource): Promise<Submission[]> {
  const out: Submission[] = [];
  for await (const s of src.read()) out.push(s);
  return out;
}

function make(
  fetchImpl: typeof fetch,
  extra: { pageSize?: number; fields?: string[]; maxPages?: number; timeoutMs?: number } = {},
): KoboSource {
  return new KoboSource({
    server: SERVER,
    assetUid: 'aAbC123',
    token: 'secret-token',
    fetchImpl,
    ...extra,
  });
}

describe('KoboSource', () => {
  // never answers; only ends when the caller's signal aborts, like a hung server
  const hangingFetch: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
    'rejects timeoutMs %s with a SourceError at construction',
    (timeoutMs) => {
      expect(() => make(vi.fn() as unknown as typeof fetch, { timeoutMs })).toThrow(SourceError);
    },
  );

  it('accepts the largest supported timeoutMs', () => {
    expect(() => make(vi.fn() as unknown as typeof fetch, { timeoutMs: 2_147_483_647 })).not.toThrow();
  });

  it('fails with a SourceError naming the server and the timeout when kobo never answers', async () => {
    const err = await collect(make(hangingFetch, { timeoutMs: 5 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect((err as Error).message).toContain(SERVER);
    expect((err as Error).message).toContain('5 ms');
  }, 500);

  it('reports a timeout that fires while the body is being read', async () => {
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = new ReadableStream({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
        },
      });
      return new Response(body, { status: 200 });
    };
    const err = await collect(make(fetchImpl, { timeoutMs: 5 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect((err as Error).message).toContain('did not answer within 5 ms');
  }, 500);

  it('passes a 30 second timeout signal by default', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    try {
      await collect(make(async () => json({ next: null, results: [] })));
      expect(spy).toHaveBeenCalledWith(30_000);
    } finally {
      spy.mockRestore();
    }
  });

  it('sends a JSON field selection with required metadata on every page', async () => {
    const calls: URL[] = [];
    const fields = ['group/question', '_id', 'label', 'label'];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      calls.push(url);
      return calls.length === 1
        ? json({ next: `${SERVER}/api/v2/assets/aAbC123/data/?start=1&fields=%5B%22other%22%5D`, results: [{ _id: 1 }] })
        : json({ next: null, results: [{ _id: 2 }] });
    };
    const rows = await collect(make(fetchImpl, { fields }));
    expect(rows.map((row) => row.id)).toEqual(['1', '2']);
    expect(calls).toHaveLength(2);
    for (const url of calls) {
      expect(JSON.parse(url.searchParams.get('fields')!)).toEqual([
        '_id', '_submission_time', 'group/question', 'label',
      ]);
    }
    expect(calls[1]?.searchParams.get('start')).toBe('1');
    expect(fields).toEqual(['group/question', '_id', 'label', 'label']);
  });

  it('requests required metadata when the selected fields array is empty', async () => {
    let requested: URL | undefined;
    const fetchImpl: typeof fetch = async (input) => {
      requested = new URL(String(input));
      return json({ next: null, results: [] });
    };
    await collect(make(fetchImpl, { fields: [] }));
    expect(JSON.parse(requested!.searchParams.get('fields')!)).toEqual(['_id', '_submission_time']);
  });

  it('does not add field selection to any page when the option is omitted', async () => {
    const calls: URL[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      calls.push(new URL(String(input)));
      return json({ next: calls.length === 1 ? `${SERVER}/api/v2/assets/aAbC123/data/?start=1` : null, results: [] });
    };
    await collect(make(fetchImpl));
    expect(calls).toHaveLength(2);
    expect(calls.every((url) => !url.searchParams.has('fields'))).toBe(true);
  });

  it('still refuses cross-host pagination when fields are selected', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return json({ next: 'https://other.example/data/', results: [] });
    };
    await expect(collect(make(fetchImpl, { fields: ['label'] }))).rejects.toThrow(/different host/);
    expect(calls).toBe(1);
  });

  it('sends the token and asks for ordered json pages', async () => {
    const calls: { url: string; headers: Headers }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), headers: new Headers(init?.headers) });
      return json({ count: 0, next: null, results: [] });
    };
    await collect(make(fetchImpl, { pageSize: 50 }));

    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/api/v2/assets/aAbC123/data/');
    expect(url.searchParams.get('format')).toBe('json');
    expect(url.searchParams.get('limit')).toBe('50');
    expect(url.searchParams.get('sort')).toBe('{"_id":1}');
    expect(calls[0]!.headers.get('authorization')).toBe('Token secret-token');
  });

  it('maps records and follows next across pages', async () => {
    const page2 = `${SERVER}/api/v2/assets/aAbC123/data/?start=2&limit=2`;
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).includes('start=2')) {
        return json({ next: null, results: [{ _id: 103, name: 'Chidi' }] });
      }
      return json({
        next: page2,
        results: [
          { _id: 101, _submission_time: '2026-11-02T08:30:00', name: 'Amina' },
          { _id: 102, _submission_time: '2026-11-02T09:10:00', name: 'Brian' },
        ],
      });
    };
    const rows = await collect(make(fetchImpl));

    expect(rows.map((r) => r.id)).toEqual(['101', '102', '103']);
    expect(rows[0]?.fields['name']).toBe('Amina');
    expect(rows[0]?.submittedAt.toISOString()).toBe('2026-11-02T08:30:00.000Z');
  });

  it('refuses a next link on another host', async () => {
    const fetchImpl: typeof fetch = async () =>
      json({ next: 'https://evil.example/steal', results: [{ _id: 1 }] });
    await expect(collect(make(fetchImpl))).rejects.toThrow(/different host/);
  });

  it('maps auth and missing asset errors without leaking the token', async () => {
    const unauthorized: typeof fetch = async () => json({ detail: 'nope' }, 401);
    const err = await collect(make(unauthorized)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect((err as Error).message).toMatch(/rejected the api token/);
    expect((err as Error).message).toContain(SERVER);
    expect((err as Error).message).toContain('Check that the token was created on this server.');
    expect((err as Error).message).not.toContain('secret-token');

    const missing: typeof fetch = async () => json({ detail: 'Not found.' }, 404);
    await expect(collect(make(missing))).rejects.toThrow(/asset aAbC123 not found/);

    const broken: typeof fetch = async () => json({}, 500);
    await expect(collect(make(broken))).rejects.toThrow(/http 500/);
  });

  it('wraps network failures and bad payloads', async () => {
    const down: typeof fetch = async () => {
      throw new Error('ECONNRESET');
    };
    await expect(collect(make(down))).rejects.toThrow(/cannot reach kobo/);

    const odd: typeof fetch = async () => json({ rows: [] });
    await expect(collect(make(odd))).rejects.toThrow(/unexpected shape/);

    const noId: typeof fetch = async () => json({ next: null, results: [{ name: 'x' }] });
    await expect(collect(make(noId))).rejects.toThrow(/without an _id/);
  });

  it('stops with a SourceError when pagination repeats a link', async () => {
    const page2 = `${SERVER}/api/v2/assets/aAbC123/data/?start=1&limit=1`;
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      if (calls > 5) return json({ next: null, results: [] });
      return json({ next: page2, results: [{ _id: calls }] });
    };

    const err = await collect(make(fetchImpl, { pageSize: 1 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect((err as Error).message).toMatch(/already requested/);
    expect(calls).toBe(2);
  });

  it('detects a pagination cycle back to the first page even with fields selected', async () => {
    const firstPage = `${SERVER}/api/v2/assets/aAbC123/data/?format=json&limit=1&sort=%7B%22_id%22%3A1%7D`;
    const page2 = `${SERVER}/api/v2/assets/aAbC123/data/?start=1&limit=1`;
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      if (calls > 5) return json({ next: null, results: [] });
      const next = calls % 2 === 1 ? page2 : firstPage;
      return json({ next, results: [{ _id: calls }] });
    };

    const err = await collect(make(fetchImpl, { pageSize: 1, fields: ['label'] })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect((err as Error).message).toMatch(/already requested/);
    expect(calls).toBe(2);
  });

  it('stops a runaway pagination sequence when maxPages is exceeded', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      if (calls > 5) return json({ next: null, results: [] });
      return json({
        next: `${SERVER}/api/v2/assets/aAbC123/data/?start=${calls}&limit=1`,
        results: [{ _id: calls }],
      });
    };

    const err = await collect(make(fetchImpl, { pageSize: 1, maxPages: 2 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect((err as Error).message).toMatch(/exceeded.*2 pages/);
    expect(calls).toBe(2);
  });

  it('reads all pages when the total page count equals maxPages', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return json({
        next: calls < 2 ? `${SERVER}/api/v2/assets/aAbC123/data/?start=${calls}&limit=1` : null,
        results: [{ _id: calls }],
      });
    };

    const rows = await collect(make(fetchImpl, { pageSize: 1, maxPages: 2 }));
    expect(rows.map((r) => r.id)).toEqual(['1', '2']);
    expect(calls).toBe(2);
  });

  it('rejects non-positive or non-integer maxPages values', () => {
    const noop: typeof fetch = async () => json({ next: null, results: [] });
    expect(() => make(noop, { maxPages: 0 })).toThrow(SourceError);
    expect(() => make(noop, { maxPages: -1 })).toThrow(SourceError);
    expect(() => make(noop, { maxPages: 1.5 })).toThrow(SourceError);
    expect(() => make(noop, { maxPages: Number.NaN })).toThrow(SourceError);
  });
});
