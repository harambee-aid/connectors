# @harambee-aid/connectors

The connectors behind [Harambee](https://github.com/harambee-aid): sources that read
beneficiary submissions, a writer for the instruction file the Stellar Disbursement
Platform (SDP) takes, and a client for the SDP itself.

The data types and the validation, dedupe and pricing logic live in
[`@harambee-aid/core`](https://github.com/harambee-aid/core). The command line that ties
it together is [`cli`](https://github.com/harambee-aid/cli).

## Install

```sh
pnpm add @harambee-aid/connectors @harambee-aid/core
```

Needs Node 22 or newer. The package is ESM only.

## What is in it

| Export | What it does |
|---|---|
| `ArraySource` | Serves submissions from an array in memory, with no file or server |
| `CsvSource` | Reads submissions from a CSV file, such as a KoboToolbox export |
| `KoboSource` | Reads submissions from the KoboToolbox API, page by page |
| `OdkCentralSource` | Reads submissions from ODK Central via the OData endpoint |
| `CommCareSource` | Reads submissions from CommCare HQ via the REST API |
| `KoboWriteback` | Marks submissions Approved, Not Approved or On Hold in Kobo |
| `buildInstructionsCsv` | Turns transfers from `core` into the file the SDP expects |
| `SdpClient` | Creates a disbursement, uploads the file, lists payments and receivers |

## Example

This reads a CSV, builds a batch, stages it in the SDP and lists the payments.

```ts
import { buildBatch } from '@harambee-aid/core';
import { CsvSource, SdpClient, buildInstructionsCsv } from '@harambee-aid/connectors';

const submissions = [];
for await (const s of new CsvSource({ path: './registrations.csv' }).read()) submissions.push(s);

const batch = buildBatch(submissions, {
  name: 'November payout',
  mapping: { name: 'name', phone: 'phone', verification: 'dob', householdSize: 'members' },
  validation: { contact: 'PHONE_NUMBER', defaultCountry: 'KE', verification: 'DATE_OF_BIRTH' },
  amount: { rule: { type: 'per_household', base: '10', perMember: '5' } },
});

const sdp = new SdpClient({ baseUrl: process.env.SDP_URL, apiKey: process.env.SDP_API_KEY });

const disbursement = await sdp.createDisbursement({
  name: batch.name,
  assetId: process.env.SDP_ASSET_ID,
  walletId: process.env.SDP_WALLET_ID,
  contactType: 'PHONE_NUMBER',
  verificationField: 'DATE_OF_BIRTH',
});

const csv = buildInstructionsCsv(batch.transfers, { contact: 'PHONE_NUMBER', verification: true });
await sdp.uploadInstructions(disbursement.id, csv);

// the disbursement is now READY. Someone with approval rights starts it in the SDP.
for await (const p of sdp.listPayments({ type: 'DISBURSEMENT' })) {
  console.log(p.externalPaymentId, p.status);
}

// check how many receivers have registered their wallets
for await (const r of sdp.listDisbursementReceivers(disbursement.id)) {
  console.log(r.id, r.walletStatus);
}
```

## Try it without a file or a server

`ArraySource` serves submissions from an array. It can be read more than once, so it is handy for
trying the pipeline or writing a test.

```ts
import { ArraySource } from '@harambee-aid/connectors';

const source = new ArraySource([
  { id: 'example-1', submittedAt: new Date('2026-01-01T00:00:00Z'), fields: { name: 'Example One', members: '3' } },
  { id: 'example-2', submittedAt: new Date('2026-01-02T00:00:00Z'), fields: { name: 'Example Two', members: '5' } },
]);

for await (const s of source.read()) console.log(s.id);
```

## ODK Central

`OdkCentralSource` reads submissions from ODK Central's OData endpoint:

```ts
import { OdkCentralSource } from '@harambee-aid/connectors';

const source = new OdkCentralSource({
  server: 'https://central.example.org',
  projectId: '1',
  formId: 'registration',
  email: 'user@example.org',
  password: process.env.ODK_PASSWORD,
});

for await (const s of source.read()) console.log(s.id);
```

The ODK source is tested against responses based on the documented API, not a live server.

## CommCare

`CommCareSource` reads submissions from CommCare HQ's API:

```ts
import { CommCareSource } from '@harambee-aid/connectors';

const source = new CommCareSource({
  server: 'https://www.commcarehq.org',
  domain: 'my-project',
  appId: 'abc123',
  username: 'user@example.org',
  apiKey: process.env.COMMCARE_API_KEY,
});

for await (const s of source.read()) console.log(s.id);
```

The CommCare source is tested against responses based on the documented API, not a live server.

## Staging, never paying

`SdpClient` has no method to start, pause or approve a disbursement, and a test keeps it
that way. Uploading the instruction file moves a disbursement from `DRAFT` to `READY`.
Only a person in the SDP can start it, and starting is what begins payments.

## How payments are matched back

`buildInstructionsCsv` writes each submission id into the `paymentID` column. The SDP
returns it as `externalPaymentId` on every payment, so a payment can always be traced to
the submission it came from. The SDP allows at most 64 characters in the id columns, and
the writer checks that before anything is uploaded.

## Notes on each connector

**CsvSource**
- Needs an id column, `_id` by default (set `idColumn` to change it). Repeated ids are an
  error.
- Reads `_submission_time` when it is there. Kobo writes it in UTC without a zone, and it
  is read that way.
- `delimiter` defaults to a comma.
- Set `delimiter: 'auto'` to detect commas, semicolons, or tabs from the header.
  Delimiters inside quoted header cells are ignored; ambiguous or single-column
  headers fall back to a comma. Explicit delimiters still take precedence.

**KoboSource**
- Accepts `fields: ['group/question', 'household_size']` to request only selected
  questions on every page. `_id` and `_submission_time` are always included in that
  selection, and duplicate field names are removed. Omitting `fields` keeps the full
  submission behavior; `fields: []` requests metadata only.
- Authenticates with your API token and asks for submissions in id order.
- Follows the `next` link only when it stays on the configured server, so the token never
  goes to another host.
- Repeat groups come through as arrays and are read with `core`'s field mapping, for
  example `members[0]/name`.

Use the base URL shown in your browser when you sign in to KoboToolbox as `server`.
For the public instances, use [Global](https://kf.kobotoolbox.org/) or
[European Union](https://eu.kobotoolbox.org/). For a self-hosted instance, use the base
URL supplied by your organization.

On that same server, open your profile menu, then **Account Settings → Security**,
and copy your API key into the `token` option. Use the token from the selected
server. See the [KoboToolbox API guide](https://support.kobotoolbox.org/api.html).

**KoboWriteback**
- Kobo only lets a client set the validation status, so that is all this does. It never
  edits the answers a respondent gave.
- Sends submissions in batches and refuses ids that are not numbers before sending any.

**SdpClient**
- Authenticates with `Authorization: Bearer SDP_...`. The key is never put in an error
  message.
- The SDP is multi-tenant and picks the tenant from the subdomain, so `baseUrl` looks like
  `http://acme.stellar.local:8000`.
- Failures raise `SdpError` with the HTTP status. When the SDP rejects the instruction
  file, the line-by-line reasons are in `error.extras`.

## Runnable examples

`examples/` has two short scripts that use the package the way a user would.

**CSV to an instruction file** reads invented registrations, builds a batch and prints the
instruction CSV the SDP takes. No network and no credentials, so CI runs it on every
change:

```sh
pnpm install
pnpm build          # the examples import the built package
node examples/csv-to-instructions.mjs
```

```csv
phone,id,amount,verification,paymentID
+254712000001,synthetic-001,1000.00,1990-04-12,synthetic-001
+254712000002,synthetic-002,1750.00,1985-09-30,synthetic-002
```

A row that cannot be paid is listed on stderr with the reason, so stdout stays a clean CSV
you can redirect to a file.

**Kobo read** prints the first submission ids of one form. It needs read access to that
form, so it does not run in CI:

```sh
KOBO_SERVER=https://kf.kobotoolbox.org \
KOBO_ASSET_UID=your-form-uid \
KOBO_TOKEN=your-api-token \
node examples/kobo-read.mjs
```

The token is the API key from your profile menu on that server, the same one `KoboSource`
takes. Nothing is written back to Kobo.

## Development

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

See the [contributing guide](https://github.com/harambee-aid/.github/blob/main/CONTRIBUTING.md).

## Contributing and safety

Pull requests touching `.github/`, `.vscode/`, lockfiles, package scripts, or binaries need a maintainer's review. The safety check blocks risky changes for review; passing it does not replace reading the changes.

## License

Apache-2.0
