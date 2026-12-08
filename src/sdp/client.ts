import { z } from 'zod';

/**
 * The statuses the SDP assigns to a payment. Exported as a list as well as a
 * type so a value from an untyped source can be checked before it is used.
 */
export const SDP_PAYMENT_STATUSES = Object.freeze([
  'DRAFT',
  'READY',
  'PENDING',
  'PAUSED',
  'SUCCESS',
  'FAILED',
  'CANCELED',
] as const);

export type SdpPaymentStatus = (typeof SDP_PAYMENT_STATUSES)[number];

/** The statuses the SDP assigns to a disbursement. */
export const SDP_DISBURSEMENT_STATUSES = Object.freeze([
  'DRAFT',
  'READY',
  'STARTED',
  'PAUSED',
  'COMPLETED',
  'CANCELED',
] as const);

export type SdpDisbursementStatus = (typeof SDP_DISBURSEMENT_STATUSES)[number];

/**
 * A status this version of the client does not know. A newer SDP can add one at
 * any time, so responses keep the value verbatim instead of failing to parse.
 */
export type SdpUnknownStatus = string & { readonly __sdpUnknownStatus?: never };

export type SdpPaymentStatusValue = SdpPaymentStatus | SdpUnknownStatus;
export type SdpDisbursementStatusValue = SdpDisbursementStatus | SdpUnknownStatus;

// the guards read their own snapshot, so they keep answering correctly even if
// a caller reaches past the readonly type and edits the exported array
const paymentStatuses: ReadonlySet<string> = new Set(SDP_PAYMENT_STATUSES);
const disbursementStatuses: ReadonlySet<string> = new Set(SDP_DISBURSEMENT_STATUSES);

/** True when the platform documents this payment status. */
export function isSdpPaymentStatus(value: string): value is SdpPaymentStatus {
  return paymentStatuses.has(value);
}

/** True when the platform documents this disbursement status. */
export function isSdpDisbursementStatus(value: string): value is SdpDisbursementStatus {
  return disbursementStatuses.has(value);
}

export interface SdpClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface NewDisbursement {
  name: string;
  assetId: string;
  walletId: string;
  contactType: 'PHONE_NUMBER' | 'EMAIL';
  verificationField?: 'DATE_OF_BIRTH' | 'YEAR_MONTH' | 'PIN' | 'NATIONAL_ID_NUMBER';
  messageTemplate?: string;
}

export interface SdpDisbursement {
  id: string;
  name: string;
  status: SdpDisbursementStatusValue;
}

export interface SdpPayment {
  id: string;
  status: SdpPaymentStatusValue;
  amount: string;
  externalPaymentId?: string;
  disbursementId?: string;
  stellarTransactionId?: string;
}

export interface DisbursementReceiver {
  id: string;
  walletStatus: string;
}

export interface SdpHealth {
  version: string;
}

export interface PaymentQuery {
  status?: SdpPaymentStatus;
  type?: 'DISBURSEMENT' | 'DIRECT';
  createdAfter?: Date;
  pageSize?: number;
}

export class SdpError extends Error {
  override name = 'SdpError';

  constructor(
    message: string,
    readonly status?: number,
    readonly extras?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const disbursementSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  status: z.string(),
});

const paymentSchema = z.object({
  id: z.string().min(1),
  // kept as a plain string on purpose: an unrecognised status is carried
  // through, not rejected, so a platform update cannot break a run
  status: z.string(),
  amount: z.string(),
  external_payment_id: z.string().optional(),
  stellar_transaction_id: z.string().optional(),
  disbursement: z.object({ id: z.string() }).optional(),
});

const receiverSchema = z.object({
  id: z.string().min(1),
  wallet_status: z.string(),
});

const pageSchema = z.object({
  pagination: z.object({ next: z.string().optional() }),
  data: z.array(z.unknown()),
});

const errorSchema = z.object({
  error: z.string().optional(),
  extras: z.record(z.string(), z.unknown()).optional(),
});

const healthSchema = z.object({
  version: z.string(),
});

// this client can stage a disbursement but has no way to start one. releasing
// the money stays a decision for the organization's own approver in the SDP
export class SdpClient {
  private readonly base: URL;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: SdpClientOptions) {
    const base = new URL(opts.baseUrl);
    if (!base.pathname.endsWith('/')) base.pathname += '/';
    this.base = base;
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async health(): Promise<SdpHealth> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url('health'), {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new SdpError(
        `cannot reach the SDP at ${this.base.origin}: ${(err as Error).message}`,
      );
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = undefined;
    }
    if (!res.ok) throw this.failure(res.status, json);
    if (json === undefined) throw new SdpError('the SDP returned a response that is not json');
    return this.parse(healthSchema, json);
  }

  async createDisbursement(input: NewDisbursement): Promise<SdpDisbursement> {
    const body: Record<string, string> = {
      name: input.name,
      asset_id: input.assetId,
      wallet_id: input.walletId,
      registration_contact_type: input.contactType,
    };
    if (input.verificationField) body['verification_field'] = input.verificationField;
    if (input.messageTemplate) body['receiver_registration_message_template'] = input.messageTemplate;

    const res = await this.send(this.url('disbursements'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return this.parse(disbursementSchema, res);
  }

  async getDisbursement(id: string): Promise<SdpDisbursement> {
    const res = await this.send(this.url(`disbursements/${encodeURIComponent(id)}`));
    return this.parse(disbursementSchema, res);
  }

  async uploadInstructions(id: string, csv: string, fileName = 'instructions.csv'): Promise<void> {
    const form = new FormData();
    form.set('file', new Blob([csv], { type: 'text/csv' }), fileName);
    await this.send(this.url(`disbursements/${encodeURIComponent(id)}/instructions`), {
      method: 'POST',
      body: form,
    });
  }

  async getPayment(id: string): Promise<SdpPayment> {
    const res = await this.send(this.url(`payments/${encodeURIComponent(id)}`));
    const p = this.parse(paymentSchema, res);
    const payment: SdpPayment = { id: p.id, status: p.status, amount: p.amount };
    if (p.external_payment_id) payment.externalPaymentId = p.external_payment_id;
    if (p.stellar_transaction_id) payment.stellarTransactionId = p.stellar_transaction_id;
    if (p.disbursement) payment.disbursementId = p.disbursement.id;
    return payment;
  }

  async *listPayments(query: PaymentQuery = {}): AsyncIterable<SdpPayment> {
    const first = this.url('payments');
    first.searchParams.set('page_limit', String(query.pageSize ?? 100));
    if (query.status) first.searchParams.set('status', query.status);
    if (query.type) first.searchParams.set('type', query.type);
    // the platform only accepts a calendar date here and rejects a full timestamp
    if (query.createdAfter) first.searchParams.set('created_at_after', query.createdAfter.toISOString().slice(0, 10));

    let next: URL | undefined = first;
    while (next) {
      const page: z.infer<typeof pageSchema> = this.parse(pageSchema, await this.send(next));
      for (const item of page.data) {
        const p = this.parse(paymentSchema, item);
        const payment: SdpPayment = { id: p.id, status: p.status, amount: p.amount };
        if (p.external_payment_id) payment.externalPaymentId = p.external_payment_id;
        if (p.stellar_transaction_id) payment.stellarTransactionId = p.stellar_transaction_id;
        if (p.disbursement) payment.disbursementId = p.disbursement.id;
        yield payment;
      }
      next = page.pagination.next ? this.follow(page.pagination.next) : undefined;
    }
  }

  async *listDisbursementReceivers(id: string): AsyncIterable<DisbursementReceiver> {
    const first = this.url(`disbursements/${encodeURIComponent(id)}/receivers`);
    first.searchParams.set('page_limit', '100');

    let next: URL | undefined = first;
    while (next) {
      const page: z.infer<typeof pageSchema> = this.parse(pageSchema, await this.send(next));
      for (const item of page.data) {
        const r = this.parse(receiverSchema, item);
        yield { id: r.id, walletStatus: r.wallet_status };
      }
      next = page.pagination.next ? this.follow(page.pagination.next) : undefined;
    }
  }

  private url(path: string): URL {
    return new URL(path, this.base);
  }

  // next links come back relative. the key only ever goes to the configured host
  private follow(link: string): URL {
    const url = new URL(link, this.base.origin);
    if (url.origin !== this.base.origin) {
      throw new SdpError('the SDP pointed pagination at a different host, refusing to follow it');
    }
    return url;
  }

  private async send(url: URL, init: RequestInit = {}): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.apiKey}`);
    headers.set('Accept', 'application/json');

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        ...init,
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new SdpError(`cannot reach the SDP at ${this.base.origin}: ${(err as Error).message}`);
    }

    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = undefined;
    }

    if (!res.ok) throw this.failure(res.status, json);
    if (json === undefined) throw new SdpError('the SDP returned a response that is not json');
    return json;
  }

  private failure(status: number, body: unknown): SdpError {
    if (status === 401) return new SdpError('the SDP rejected the API key', status);
    if (status === 403) return new SdpError('the API key is not allowed to do that', status);

    const parsed = errorSchema.safeParse(body);
    const message = (parsed.success && parsed.data.error) || `request failed (http ${status})`;
    return new SdpError(message, status, parsed.success ? parsed.data.extras : undefined);
  }

  private parse<T>(schema: z.ZodType<T>, value: unknown): T {
    const result = schema.safeParse(value);
    if (!result.success) throw new SdpError('the SDP returned a response in an unexpected shape');
    return result.data;
  }
}
