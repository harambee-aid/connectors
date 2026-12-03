import { z } from 'zod';
import { requireSecureTransport } from '../http.js';
import type { Submission } from '@harambee-aid/core';
import { SourceError, parseSubmissionTime, type SubmissionSource } from './source.js';

export interface KoboSourceOptions {
  server: string;
  assetUid: string;
  token: string;
  pageSize?: number;
  fields?: string[];
  allowInsecureHttp?: boolean;
  fetchImpl?: typeof fetch;
}

const pageSchema = z.object({
  next: z.string().nullable().optional(),
  results: z.array(z.record(z.string(), z.unknown())),
});

export class KoboSource implements SubmissionSource {
  private readonly origin: string;
  private readonly assetUid: string;
  private readonly token: string;
  private readonly pageSize: number;
  private readonly fields: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: KoboSourceOptions) {
    requireSecureTransport(opts.server, opts.allowInsecureHttp, (m) => new SourceError(m));
    this.origin = new URL(opts.server).origin;
    this.assetUid = opts.assetUid;
    this.token = opts.token;
    this.pageSize = opts.pageSize ?? 500;
    this.fields = opts.fields === undefined
      ? undefined
      : JSON.stringify([...new Set(['_id', '_submission_time', ...opts.fields])]);
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async *read(): AsyncIterable<Submission> {
    const first = new URL(`/api/v2/assets/${encodeURIComponent(this.assetUid)}/data/`, this.origin);
    first.searchParams.set('format', 'json');
    first.searchParams.set('limit', String(this.pageSize));
    first.searchParams.set('sort', '{"_id":1}');

    const now = new Date();
    let url: string | null = first.toString();
    while (url) {
      const page = await this.fetchPage(url);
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

  private async fetchPage(url: string): Promise<z.infer<typeof pageSchema>> {
    // the token only ever goes to the server we were configured with
    if (new URL(url).origin !== this.origin) {
      throw new SourceError('kobo pagination pointed at a different host, refusing to follow it');
    }

    // Kobo expects a JSON list. Apply it here so pagination links cannot
    // silently drop the caller's selection or the metadata needed to map rows.
    if (this.fields !== undefined) {
      const selected = new URL(url);
      selected.searchParams.set('fields', this.fields);
      url = selected.toString();
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        headers: { Authorization: `Token ${this.token}`, Accept: 'application/json' },
      });
    } catch (err) {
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
    if (!parsed.success) {
      throw new SourceError('kobo returned a response in an unexpected shape');
    }
    return parsed.data;
  }
}
