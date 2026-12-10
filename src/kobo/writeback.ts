export type KoboValidation = 'approved' | 'not_approved' | 'on_hold';

export interface SetValidationOptions {
  dryRun?: boolean;
}

export interface KoboWritebackOptions {
  server: string;
  assetUid: string;
  token: string;
  batchSize?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export class KoboWriteError extends Error {
  override name = 'KoboWriteError';
}

const UIDS: Record<KoboValidation, string> = {
  approved: 'validation_status_approved',
  not_approved: 'validation_status_not_approved',
  on_hold: 'validation_status_on_hold',
};

const MAX_RETRIES = 3;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

// kobo only lets a client set a submission's validation status, so that is all
// this does. it never edits the answers a respondent gave
export class KoboWriteback {
  private readonly origin: string;
  private readonly assetUid: string;
  private readonly token: string;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: KoboWritebackOptions) {
    this.origin = new URL(opts.server).origin;
    this.assetUid = opts.assetUid;
    this.token = opts.token;
    this.batchSize = opts.batchSize ?? 100;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  // returns how many submissions it asked kobo to update.
  // with dryRun: true, returns the count without sending any requests.
  async setValidation(
    submissionIds: readonly string[],
    status: KoboValidation,
    opts: SetValidationOptions = {},
  ): Promise<number> {
    const ids = [...new Set(submissionIds)].map((id) => {
      if (!/^\d+$/.test(id)) throw new KoboWriteError(`"${id}" is not a kobo submission id`);
      return Number(id);
    });

    if (opts.dryRun) return ids.length;

    for (let i = 0; i < ids.length; i += this.batchSize) {
      await this.patchWithRetry(ids.slice(i, i + this.batchSize), UIDS[status]);
    }
    return ids.length;
  }

  private async patchWithRetry(ids: number[], uid: string): Promise<void> {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const res = await this.patch(ids, uid);
      if (res.ok) return;

      // 401, 403, 404 are definitive, no retry
      if (res.status === 401) {
        throw new KoboWriteError(
          `kobo rejected the api token (http 401) on ${this.origin}. Check that the token was created on this server.`,
        );
      }
      if (res.status === 403) {
        throw new KoboWriteError(`kobo rejected the api token (http ${res.status})`);
      }
      if (res.status === 404) {
        throw new KoboWriteError(`kobo asset ${this.assetUid} not found on ${this.origin}`);
      }

      if (!RETRY_STATUSES.has(res.status)) {
        throw new KoboWriteError(`kobo request failed (http ${res.status})`);
      }

      if (attempt < MAX_RETRIES) {
        const retryAfterHeader = res.headers.get('retry-after');
        const retryAfterMs = retryAfterHeader ? Number(retryAfterHeader) * 1000 : NaN;
        const delay = isFinite(retryAfterMs) && retryAfterMs > 0
          ? retryAfterMs
          : Math.min(1000 * 2 ** attempt, 8000);
        await this.sleep(delay);
        continue;
      }

      throw new KoboWriteError(`kobo request failed (http ${res.status})`);
    }
  }

  private async patch(ids: number[], uid: string): Promise<Response> {
    const url = new URL(
      `/api/v2/assets/${encodeURIComponent(this.assetUid)}/data/validation_statuses/`,
      this.origin,
    );

    try {
      return await this.fetchImpl(url, {
        method: 'PATCH',
        headers: {
          Authorization: `Token ${this.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ payload: { submission_ids: ids, 'validation_status.uid': uid } }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new KoboWriteError(`cannot reach kobo at ${this.origin}: ${(err as Error).message}`);
    }
  }
}
