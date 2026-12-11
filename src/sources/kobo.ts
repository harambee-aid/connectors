import { z } from 'zod';
import { requireSecureTransport } from '../http.js';
import type { Submission } from '@harambee-aid/core';
import { SourceError, parseSubmissionTime, type SubmissionSource } from './source.js';

const DEFAULT_MAX_PAGES = 10_000;

export interface KoboSourceOptions {
  server: string;
  assetUid: string;
  token: string;
  pageSize?: number;
  maxPages?: number;
  fields?: string[];
  timeoutMs?: number;
  allowInsecureHttp?: boolean;
  fetchImpl?: typeof fetch;
}

// largest delay a timer accepts (signed 32-bit); AbortSignal.timeout rejects or clamps beyond it
const MAX_TIMEOUT_MS = 2_147_483_647;

const pageSchema = z.object({
  next: z.string().nullable().optional(),
  results: z.array(z.record(z.string(), z.unknown())),
});

export class KoboSource implements SubmissionSource {
  private readonly origin: string;
  private readonly assetUid: string;
  private readonly token: string;
  private readonly pageSize: number;
  private readonly maxPages: number;
  private readonly fields: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: KoboSourceOptions) {
    requireSecureTransport(opts.server, opts.allowInsecureHttp, (m) => new SourceError(m));
    this.origin = new URL(opts.server).origin;
    this.assetUid = opts.assetUid;
    this.token = opts.token;
    this.pageSize = opts.pageSize ?? 500;
    const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
    if (!Number.isInteger(maxPages) || maxPages < 1) {
      throw new SourceError('kobo maxPages must be a positive integer');
    }
    this.maxPages = maxPages;
    this.fields = opts.fields === undefined
      ? undefined
      : JSON.stringify([...new Set(['_id', '_submission_time', ...opts.fields])]);
    const timeoutMs = opts.timeoutMs ?? 30_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new SourceError(
        `kobo timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}, got ${String(timeoutMs)}`,
      );
    }
    this.timeoutMs = timeoutMs;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async *read(): AsyncIterable<Submission> {
    const first = new URL(`/api/v2/assets/${encodeURIComponent(this.assetUid)}/data/`, this.origin);
    first.searchParams.set('format', 'json');
    first.searchParams.set('limit', String(this.pageSize));
    first.searchParams.set('sort', '{"_id":1}');

    const now = new Date();
    const seen = new Set<string>();
    let pages = 0;
    let url: string | null = first.toString();
    while (url) {
      const requestUrl = this.preparePageUrl(url);
      if (seen.has(requestUrl)) {
        throw new SourceError('kobo pagination repeated a link that was already requested, refusing to follow it');
      }
      if (pages >= this.maxPages) {
        throw new SourceError(`kobo pagination exceeded the limit of ${this.maxPages} pages`);
      }
      seen.add(requestUrl);
      pages += 1;

      const page = await this.fetchPage(requestUrl);
      for (const record of page.results) {
        const rawId = record['_id'];
        if (typeof rawId !== 'number' && typeof rawId !== 'string') {
          throw new SourceError('kobo returned a submission without an _id');
        }
        yield {
          id: String(rawId),
          submittedAt: parseSubmissionTime(record['_submission_time'], now),
          fields: record,
        };
      }
      url = page.next ?? null;
    }
  }

  private preparePageUrl(url: string): string {
    // the token only ever goes to the server we were configured with
    const parsed = new URL(url);
    if (parsed.origin !== this.origin) {
      throw new SourceError('kobo pagination pointed at a different host, refusing to follow it');
    }

    // Kobo expects a JSON list. Apply it here so pagination links cannot
    // silently drop the caller's selection or the metadata needed to map rows.
    if (this.fields !== undefined) {
      parsed.searchParams.set('fields', this.fields);
    }
    return parsed.toString();
  }

  private async fetchPage(url: string): Promise<z.infer<typeof pageSchema>> {
    // one signal covers the headers and the body read
    const signal = AbortSignal.timeout(this.timeoutMs);
    const timedOut = (): SourceError =>
      new SourceError(`kobo at ${this.origin} did not answer within ${this.timeoutMs} ms`);

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        headers: { Authorization: `Token ${this.token}`, Accept: 'application/json' },
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw timedOut();
      throw new SourceError(`cannot reach kobo at ${this.origin}: ${(err as Error).message}`);
    }

    if (res.status === 401 || res.status === 403) {
      throw new SourceError(`kobo rejected the api token (http ${res.status})`);
    }
    if (res.status === 404) {
      throw new SourceError(`kobo asset ${this.assetUid} not found on ${this.origin}`);
    }
    if (!res.ok) {
      throw new SourceError(`kobo request failed (http ${res.status})`);
    }

    const parsed = pageSchema.safeParse(await res.json().catch(() => null));
    if (signal.aborted) throw timedOut();
    if (!parsed.success) {
      throw new SourceError('kobo returned a response in an unexpected shape');
    }
    return parsed.data;
  }
}
