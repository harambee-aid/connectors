// bearer tokens and api keys must not cross the network in cleartext, so plain
// http is only accepted for loopback hosts unless the caller opts out
export function requireSecureTransport(
  url: string,
  allowInsecureHttp: boolean | undefined,
  makeError: (message: string) => Error,
): void {
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'http:' || allowInsecureHttp) return;
  // a trailing dot is the same dns name, so "localhost." counts as local
  const host = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost')) return;
  throw makeError(
    `refusing plain http to ${hostname}: credentials would be sent unencrypted. use https, or set allowInsecureHttp for a trusted private network`,
  );
}
