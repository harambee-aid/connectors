import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  SDP_DISBURSEMENT_STATUSES,
  SDP_PAYMENT_STATUSES,
  SdpClient,
  SdpError,
  isSdpDisbursementStatus,
  isSdpPaymentStatus,
  type PaymentQuery,
  type SdpPayment,
  type SdpPaymentStatus,
} from '../src/sdp/client.js';

const BASE = 'http://acme.stellar.local:8000';
const KEY = 'SDP_secret_key';

interface Call {
  url: URL;
  init: RequestInit;
  headers: Headers;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function client(handler: (call: Call) => Response | Promise<Response>, baseUrl = BASE) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const call = { url: new URL(String(input)), init, headers: new Headers(init.headers) };
    calls.push(call);
    return handler(call);
  };
  return { sdp: new SdpClient({ baseUrl, apiKey: KEY, fetchImpl }), calls };
}

async function collect(it: AsyncIterable<SdpPayment>): Promise<SdpPayment[]> {
  const out: SdpPayment[] = [];
  for await (const p of it) out.push(p);
  return out;
}

const payment = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  status: 'SUCCESS',
  amount: '10.00',
  external_payment_id: `sub-${id}`,
  disbursement: { id: 'd1', name: 'Nov' },
  ...extra,
});

describe('createDisbursement', () => {
  it('posts the fields the platform expects, with the key', async () => {
    const { sdp, calls } = client(() => json({ id: 'd1', name: 'Nov', status: 'DRAFT' }, 201));
    const d = await sdp.createDisbursement({
      name: 'Nov',
      assetId: 'a1',
      walletId: 'w1',
      contactType: 'PHONE_NUMBER',
      verificationField: 'DATE_OF_BIRTH',
    });

    expect(d).toEqual({ id: 'd1', name: 'Nov', status: 'DRAFT' });
    const call = calls[0]!;
    expect(call.url.toString()).toBe(`${BASE}/disbursements`);
    expect(call.init.method).toBe('POST');
    expect(call.headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(call.init.body as string)).toEqual({
      name: 'Nov',
      asset_id: 'a1',
      wallet_id: 'w1',
      registration_contact_type: 'PHONE_NUMBER',
      verification_field: 'DATE_OF_BIRTH',
    });
  });

  it('leaves out optional fields that were not given', async () => {
    const { sdp, calls } = client(() => json({ id: 'd1', name: 'Nov', status: 'DRAFT' }, 201));
    await sdp.createDisbursement({
      name: 'Nov',
      assetId: 'a1',
      walletId: 'w1',
      contactType: 'EMAIL',
    });
    const body = JSON.parse(calls[0]!.init.body as string) as Record<string, string>;
    expect(Object.keys(body)).not.toContain('verification_field');
    expect(Object.keys(body)).not.toContain('receiver_registration_message_template');
  });

  it('keeps a path prefix on the base url', async () => {
    const { sdp, calls } = client(() => json({ id: 'd1', name: 'n', status: 'DRAFT' }), `${BASE}/sdp`);
    await sdp.getDisbursement('d1');
    expect(calls[0]!.url.pathname).toBe('/sdp/disbursements/d1');
  });
});

describe('uploadInstructions', () => {
  it('sends the csv as a multipart file', async () => {
    const { sdp, calls } = client(() => json({ message: 'File uploaded successfully' }, 201));
    await sdp.uploadInstructions('d1', 'phone,id,amount\n+254712345678,1,5\n', 'nov.csv');

    const call = calls[0]!;
    expect(call.url.pathname).toBe('/disbursements/d1/instructions');
    const file = (call.init.body as FormData).get('file') as File;
    expect(file.name).toBe('nov.csv');
    expect(await file.text()).toBe('phone,id,amount\n+254712345678,1,5\n');
    expect(call.headers.get('authorization')).toBe(`Bearer ${KEY}`);
  });

  it('passes the line errors the platform reports', async () => {
    const { sdp } = client(() =>
      json({ error: 'could not parse csv file', extras: { 'line 2 - phone': 'invalid phone format. Correct format: +380445555555' } }, 400),
    );
    const err = (await sdp.uploadInstructions('d1', 'x').catch((e: unknown) => e)) as SdpError;
    expect(err).toBeInstanceOf(SdpError);
    expect(err.status).toBe(400);
    expect(err.message).toBe('could not parse csv file');
    expect(err.extras).toEqual({ 'line 2 - phone': 'invalid phone format. Correct format: +380445555555' });
  });
});

describe('listPayments', () => {
  it('asks for filtered pages and follows relative next links', async () => {
    const { sdp, calls } = client(({ url }) => {
      if (url.searchParams.get('page') === '2') {
        return json({ pagination: { pages: 2, total: 3 }, data: [payment('3')] });
      }
      return json({
        pagination: { pages: 2, total: 3, next: '/payments?page=2&page_limit=2&status=SUCCESS' },
        data: [payment('1'), payment('2')],
      });
    });

    const all = await collect(
      sdp.listPayments({ status: 'SUCCESS', type: 'DISBURSEMENT', createdAfter: new Date('2026-11-01T00:00:00Z'), pageSize: 2 }),
    );

    expect(all.map((p) => p.id)).toEqual(['1', '2', '3']);
    expect(calls).toHaveLength(2);
    const q = calls[0]!.url.searchParams;
    expect(q.get('status')).toBe('SUCCESS');
    expect(q.get('type')).toBe('DISBURSEMENT');
    expect(q.get('page_limit')).toBe('2');
    expect(q.get('created_at_after')).toBe('2026-11-01');
  });

  it('maps the fields we care about', async () => {
    const { sdp } = client(() =>
      json({ pagination: {}, data: [payment('1', { stellar_transaction_id: 'abc' })] }),
    );
    expect(await collect(sdp.listPayments())).toEqual([
      {
        id: '1',
        status: 'SUCCESS',
        amount: '10.00',
        externalPaymentId: 'sub-1',
        disbursementId: 'd1',
        stellarTransactionId: 'abc',
      },
    ]);
  });

  it('copes with payments that have no external id or disbursement', async () => {
    const { sdp } = client(() =>
      json({ pagination: {}, data: [{ id: '9', status: 'DRAFT', amount: '1.00' }] }),
    );
    expect(await collect(sdp.listPayments())).toEqual([{ id: '9', status: 'DRAFT', amount: '1.00' }]);
  });

  it('refuses a next link on another host', async () => {
    const { sdp } = client(() =>
      json({ pagination: { next: 'https://evil.example/payments?page=2' }, data: [] }),
    );
    await expect(collect(sdp.listPayments())).rejects.toThrow(/different host/);
  });
});

describe('errors', () => {
  it('explains auth problems without echoing the key', async () => {
    const { sdp } = client(() => json({ error: 'Invalid API key' }, 401));
    const err = (await sdp.getDisbursement('d1').catch((e: unknown) => e)) as SdpError;
    expect(err.message).toBe('the SDP rejected the API key');
    expect(err.status).toBe(401);
    expect(err.message).not.toContain(KEY);

    const forbidden = client(() => json({ error: 'nope' }, 403)).sdp;
    await expect(forbidden.getDisbursement('d1')).rejects.toThrow(/not allowed/);
  });

  it('reports other failures, with or without a json body', async () => {
    const missing = client(() => json({ error: 'Not found' }, 404)).sdp;
    await expect(missing.getDisbursement('x')).rejects.toThrow('Not found');

    const plain = client(() => new Response('bad gateway', { status: 502 })).sdp;
    await expect(plain.getDisbursement('x')).rejects.toThrow(/http 502/);
  });

  it('wraps network failures and odd responses', async () => {
    const down = client(() => {
      throw new Error('ECONNREFUSED');
    }).sdp;
    const err = (await down.getDisbursement('x').catch((e: unknown) => e)) as SdpError;
    expect(err.message).toMatch(/cannot reach the SDP/);
    expect(err.message).not.toContain(KEY);

    const notJson = client(() => new Response('<html>', { status: 200 })).sdp;
    await expect(notJson.getDisbursement('x')).rejects.toThrow(/not json/);

    const odd = client(() => json({ id: 5 })).sdp;
    await expect(odd.getDisbursement('x')).rejects.toThrow(/unexpected shape/);
  });
});

describe('staging only', () => {
  it('has no way to start or approve a disbursement', () => {
    const { sdp } = client(() => json({}));
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(sdp));
    expect(methods.filter((m) => /^(start|approve|pause|resume|release|cancel|pay)/i.test(m))).toEqual([]);
  });
});

describe('health', () => {
  it('returns the version from GET /health (no auth required)', async () => {
    const { sdp, calls } = client(() => json({ version: '7.1.0', status: 'pass' }));
    const h = await sdp.health();
    expect(h.version).toBe('7.1.0');
    expect(calls[0]!.url.pathname).toBe('/health');
    expect(calls[0]!.headers.get('authorization')).toBeNull();
  });

  it('throws an SdpError naming the address when unreachable', async () => {
    const { sdp } = client(() => { throw new Error('ECONNREFUSED'); });
    const err = (await sdp.health().catch((e: unknown) => e)) as SdpError;
    expect(err).toBeInstanceOf(SdpError);
    expect(err.message).toMatch(/cannot reach the SDP/);
    expect(err.message).toContain(BASE);
  });

  it('throws when the response is not ok', async () => {
    const { sdp } = client(() => new Response('', { status: 503 }));
    await expect(sdp.health()).rejects.toThrow(/http 503/);
  });
});

describe('getPayment', () => {
  it('fetches a single payment by id', async () => {
    const { sdp, calls } = client(() =>
      json({
        id: 'p1',
        status: 'SUCCESS',
        amount: '10.00',
        external_payment_id: 'sub-p1',
        disbursement: { id: 'd1', name: 'Nov' },
        stellar_transaction_id: 'txhash',
      }),
    );
    const p = await sdp.getPayment('p1');
    expect(p).toEqual({
      id: 'p1',
      status: 'SUCCESS',
      amount: '10.00',
      externalPaymentId: 'sub-p1',
      disbursementId: 'd1',
      stellarTransactionId: 'txhash',
    });
    expect(calls[0]!.url.pathname).toBe('/payments/p1');
  });

  it('throws SdpError with status 404 when not found', async () => {
    const { sdp } = client(() => json({ error: 'Not found' }, 404));
    const err = (await sdp.getPayment('nope').catch((e: unknown) => e)) as SdpError;
    expect(err).toBeInstanceOf(SdpError);
    expect(err.status).toBe(404);
  });
});

describe('listDisbursementReceivers', () => {
  it('fetches receivers with pagination', async () => {
    const { sdp, calls } = client(({ url }) => {
      if (url.searchParams.get('page') === '2') {
        return json({ pagination: {}, data: [{ id: 'r3', wallet_status: 'REGISTERED' }] });
      }
      return json({
        pagination: { next: '/disbursements/d1/receivers?page=2&page_limit=100' },
        data: [
          { id: 'r1', wallet_status: 'NOT_REGISTERED' },
          { id: 'r2', wallet_status: 'REGISTERED' },
        ],
      });
    });

    const receivers = [];
    for await (const r of sdp.listDisbursementReceivers('d1')) {
      receivers.push(r);
    }

    expect(receivers).toEqual([
      { id: 'r1', walletStatus: 'NOT_REGISTERED' },
      { id: 'r2', walletStatus: 'REGISTERED' },
      { id: 'r3', walletStatus: 'REGISTERED' },
    ]);
    expect(calls[0]!.url.pathname).toBe('/disbursements/d1/receivers');
    expect(calls).toHaveLength(2);
  });
});

describe('status unions', () => {
  it('publishes the documented statuses in platform order', () => {
    expect([...SDP_PAYMENT_STATUSES]).toEqual([
      'DRAFT',
      'READY',
      'PENDING',
      'PAUSED',
      'SUCCESS',
      'FAILED',
      'CANCELED',
    ]);
    expect([...SDP_DISBURSEMENT_STATUSES]).toEqual([
      'DRAFT',
      'READY',
      'STARTED',
      'PAUSED',
      'COMPLETED',
      'CANCELED',
    ]);
  });

  it('recognises every documented status and rejects a typo or a lower-case value', () => {
    for (const status of SDP_PAYMENT_STATUSES) expect(isSdpPaymentStatus(status)).toBe(true);
    for (const status of SDP_DISBURSEMENT_STATUSES) expect(isSdpDisbursementStatus(status)).toBe(true);

    expect(isSdpPaymentStatus('SUCESS')).toBe(false);
    expect(isSdpPaymentStatus('success')).toBe(false);
    expect(isSdpDisbursementStatus('COMPLETE')).toBe(false);
    // the two vocabularies are not interchangeable
    expect(isSdpDisbursementStatus('SUCCESS')).toBe(false);
  });

  it('keeps a status this client does not know instead of throwing', async () => {
    const { sdp } = client(() =>
      json({ pagination: {}, data: [{ id: 'p1', status: 'ON_HOLD', amount: '3.00' }] }),
    );

    expect(await collect(sdp.listPayments())).toEqual([
      { id: 'p1', status: 'ON_HOLD', amount: '3.00' },
    ]);
  });

  it('freezes the published lists so a caller cannot change what a guard says', () => {
    expect(Object.isFrozen(SDP_PAYMENT_STATUSES)).toBe(true);
    expect(Object.isFrozen(SDP_DISBURSEMENT_STATUSES)).toBe(true);
  });

  it('narrows the query filter to the payment union', () => {
    expectTypeOf<PaymentQuery['status']>().toEqualTypeOf<SdpPaymentStatus | undefined>();
  });
});

// this line only exists for tsc: if a typo ever joined the union, the type
// below would be `never` and the assignment would stop compiling
const typoIsRejected: 'SUCESS' extends SdpPaymentStatus ? never : true = true;
void typoIsRejected;
