import { describe, expect, it } from 'vitest';
import { KoboWriteError, KoboWriteback } from '../src/kobo/writeback.js';
import { SdpClient, SdpError } from '../src/sdp/client.js';
import { KoboSource } from '../src/sources/kobo.js';
import { SourceError } from '../src/sources/source.js';

const SECRET = 'tok_do_not_leak';

const builders = [
  {
    name: 'SdpClient',
    error: SdpError,
    build: (url: string, allowInsecureHttp = false) =>
      new SdpClient({ baseUrl: url, apiKey: SECRET, allowInsecureHttp }),
  },
  {
    name: 'KoboSource',
    error: SourceError,
    build: (url: string, allowInsecureHttp = false) =>
      new KoboSource({ server: url, assetUid: 'aAbC123', token: SECRET, allowInsecureHttp }),
  },
  {
    name: 'KoboWriteback',
    error: KoboWriteError,
    build: (url: string, allowInsecureHttp = false) =>
      new KoboWriteback({ server: url, assetUid: 'aAbC123', token: SECRET, allowInsecureHttp }),
  },
];

describe.each(builders)('$name plain http', ({ build, error }) => {
  it.each([
    'http://sdp.example.org',
    'http://notlocalhost.example.com',
    'http://localhost.example.com',
    'http://10.0.0.5:8000',
    'http://[::2]:8000',
  ])('refuses %s', (url) => {
    expect(() => build(url)).toThrow(error);
  });

  it('names the host and the escape hatch without leaking the secret', () => {
    let message = '';
    try {
      build('http://sdp.example.org:8000');
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('sdp.example.org');
    expect(message).toContain('allowInsecureHttp');
    expect(message).not.toContain(SECRET);
  });

  it.each([
    'http://localhost',
    'http://localhost:8000',
    'http://LOCALHOST:8000',
    'http://localhost.:8000',
    'http://127.0.0.1:8000',
    'http://[::1]:8000',
    'http://harambee.sdp.localhost',
    'http://harambee.sdp.localhost:8000',
  ])('allows %s', (url) => {
    expect(() => build(url)).not.toThrow();
  });

  it('always allows https', () => {
    expect(() => build('https://sdp.example.org')).not.toThrow();
  });

  it('allows a remote http host when allowInsecureHttp is set', () => {
    expect(() => build('http://sdp.example.org', true)).not.toThrow();
  });
});
