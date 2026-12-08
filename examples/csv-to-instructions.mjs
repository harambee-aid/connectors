// Reads a CSV of registrations, builds a batch and prints the instruction file
// the Stellar Disbursement Platform takes. No network, no credentials: every
// value in registrations.csv is invented.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBatch } from '@harambee-aid/core';
import { CsvSource, buildInstructionsCsv } from '@harambee-aid/connectors';

const here = dirname(fileURLToPath(import.meta.url));

const submissions = [];
for await (const submission of new CsvSource({ path: join(here, 'registrations.csv') }).read()) {
  submissions.push(submission);
}

const batch = buildBatch(submissions, {
  name: 'Example payout',
  mapping: { name: 'name', phone: 'phone', verification: 'dob', householdSize: 'members' },
  validation: { contact: 'PHONE_NUMBER', defaultCountry: 'KE', verification: 'DATE_OF_BIRTH' },
  amount: { rule: { type: 'per_household', base: '500', perMember: '250' } },
});

// The file goes to a DRAFT disbursement. Uploading it moves the disbursement to
// READY; only a person in the SDP can start it, and starting is what pays.
process.stdout.write(
  buildInstructionsCsv(batch.transfers, { contact: 'PHONE_NUMBER', verification: true }),
);

// A rejected row is a row that cannot be paid, with the reason. They are
// reported on stderr so stdout stays a clean CSV you can pipe into a file.
if (batch.rejections.length > 0) {
  console.error(`${batch.rejections.length} row(s) cannot be paid:`);
  for (const rejection of batch.rejections) {
    console.error(`  ${rejection.submissionId}: ${rejection.code}`);
  }
}
