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

// kobo only lets a client set a submission's validation status, so that is all
// this does. it never edits the answers a respondent gave
export class KoboWriteback {
  private readonly origin: string;
  private readonly assetUid: string;
  private readonly token: string;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: KoboWritebackOptions) {
    this.origin = new URL(opts.server).origin;
    this.assetUid = opts.assetUid;
    this.token = opts.token;
    this.batchSize = opts.batchSize ?? 100;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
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
      await this.patch(ids.slice(i, i + this.batchSize), UIDS[status]);
    }
    return ids.length;
  }

  private async patch(ids: number[], uid: string): Promise<void> {
    const url = new URL(
      `/api/v2/assets/${encodeURIComponent(this.assetUid)}/data/validation_statuses/`,
      this.origin,
    );

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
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

    if (res.status === 401 || res.status === 403) {
      throw new KoboWriteError(`kobo rejected the api token (http ${res.status})`);
    }
    if (res.status === 404) {
      throw new KoboWriteError(`kobo asset ${this.assetUid} not found on ${this.origin}`);
    }
    if (!res.ok) throw new KoboWriteError(`kobo request failed (http ${res.status})`);
  }
}
