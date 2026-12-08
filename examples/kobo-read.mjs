// Reads the first submissions of a KoboToolbox form and prints their ids only.
// Needs read access to one form: KOBO_TOKEN is the API token from your profile
// menu (Account Settings -> Security) on the same server as the form.
import { KoboSource } from '@harambee-aid/connectors';

const { KOBO_SERVER, KOBO_ASSET_UID, KOBO_TOKEN } = process.env;

if (!KOBO_SERVER || !KOBO_ASSET_UID || !KOBO_TOKEN) {
  console.error(
    'Set KOBO_SERVER (for example https://kf.kobotoolbox.org), KOBO_ASSET_UID and KOBO_TOKEN.',
  );
  process.exit(1);
}

// One page of ten is enough to show the shape of a submission.
const source = new KoboSource({
  server: KOBO_SERVER,
  assetUid: KOBO_ASSET_UID,
  token: KOBO_TOKEN,
  pageSize: 10,
  maxPages: 1,
});

let shown = 0;
for await (const submission of source.read()) {
  console.log(submission.id);
  if (++shown === 5) break;
}

if (shown === 0) {
  console.error('That form has no submissions yet.');
}
