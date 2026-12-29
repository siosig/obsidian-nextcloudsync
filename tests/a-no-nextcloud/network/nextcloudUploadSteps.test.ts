// Wire-level record of NextcloudClient.uploadFile and uploadChunked: every request, in order, with its URL, headers and body.
import { requestUrl } from 'obsidian';
import { describe, it, expect, beforeEach, doubles, type Mock } from '../../testkit';
import { NO_CACHE_HEADERS } from '../../../src/network/noCacheHeaders';
import { NextcloudClient } from '../../../src/network/NextcloudClient';
import { sha256 } from '../../../src/util/hash';
import { DEFAULT_SETTINGS, DavSyncSettings, NetworkError, PreconditionFailedError, RemoteDirCreateError } from '../../../src/types';

const mockRequestUrl = requestUrl as unknown as Mock;

const settings: DavSyncSettings = {
  ...DEFAULT_SETTINGS,
  serverUrl: 'https://nc/remote.php/dav/files/alice/',
  username: 'alice',
  deviceId: 'device-abcd1234',
  networkTimeoutSeconds: 0,
};

const FILES = 'https://nc/remote.php/dav/files/alice/Vault';
const SESSION = 'https://nc/remote.php/dav/uploads/alice/obsidian-abcd1234-1000';
const AUTH = `Basic ${btoa('alice:pw')}`;
const BASE_HEADERS = { Authorization: AUTH, ...NO_CACHE_HEADERS };
const MTIME_MS = 1700000100900;
const CTIME_MS = 1700000000500;

const DATA = new TextEncoder().encode('hello').buffer as ArrayBuffer;

interface Req { url: string; method: string; headers: Record<string, string>; body?: unknown }
type Reply = { status: number; text?: string; headers?: Record<string, string> };

function serve(reply: (req: Req) => Reply): void {
  mockRequestUrl.mockImplementation((req: Req) =>
    Promise.resolve({ text: '', json: {}, arrayBuffer: new ArrayBuffer(0), headers: {}, ...reply(req) }));
}

// URL, method, headers and body of each request, in order. A binary body is decoded so it can be compared.
function sent(): { method: string; url: string; headers: Record<string, string>; body?: string }[] {
  return mockRequestUrl.mock.calls.map((c) => {
    const { method, url, headers, body } = c[0] as Req;
    const text = body instanceof ArrayBuffer ? new TextDecoder().decode(body) : body as string | undefined;
    return { method, url, headers, ...(text === undefined ? {} : { body: text }) };
  });
}

const client = (): NextcloudClient => new NextcloudClient(settings, () => 'pw', 'Vault');
const rejection = (p: Promise<unknown>): Promise<unknown> => p.then(() => null, (e: unknown) => e);

beforeEach(() => {
  mockRequestUrl.mockReset();
  doubles.spyOn(Date, 'now').mockReturnValue(1000);
});

describe('NextcloudClient.uploadFile requests', () => {
  it('sends one PUT with the checksum, the times and If-Match', async () => {
    serve(() => ({ status: 201 }));
    await client().uploadFile('a.md', DATA, MTIME_MS, { ctime: CTIME_MS, ifMatchEtag: '"e1"' });
    expect(sent()).toEqual([{
      method: 'PUT',
      url: `${FILES}/a.md`,
      headers: {
        ...BASE_HEADERS, 'OC-Checksum': `SHA256:${await sha256(DATA)}`,
        'X-OC-MTime': '1700000100', 'X-OC-CTime': '1700000000', 'If-Match': '"e1"',
      },
      body: 'hello',
    }]);
  });

  it('omits the headers of absent or invalid values and takes a precomputed checksum', async () => {
    serve(() => ({ status: 201 }));
    await client().uploadFile('a.md', DATA, 0, { precomputedSha256: 'abc', ctime: 86400000, ifMatchEtag: null });
    expect(sent()[0].headers).toEqual({ ...BASE_HEADERS, 'OC-Checksum': 'SHA256:abc' });
  });

  it('treats a status below 200 as a failed PUT', async () => {
    serve(() => ({ status: 199 }));
    const err = await rejection(client().uploadFile('a.md', DATA)) as NetworkError;
    expect([err.status, err.method]).toEqual([199, 'PUT']);
  });

  it('maps 412 to PreconditionFailedError', async () => {
    serve(() => ({ status: 412 }));
    expect(await rejection(client().uploadFile('a.md', DATA))).toBeInstanceOf(PreconditionFailedError);
  });
});

describe('NextcloudClient.uploadChunked requests', () => {
  const sessionMkcol = { method: 'MKCOL', url: SESSION, headers: BASE_HEADERS };
  const chunk = (offset: number, body: string) =>
    ({ method: 'PUT', url: `${SESSION}/${String(offset).padStart(15, '0')}`, headers: BASE_HEADERS, body });
  const cleanup = { method: 'DELETE', url: SESSION, headers: BASE_HEADERS };
  const checksum = async () => `SHA256:${await sha256(DATA)}`;
  const move = async (extra: Record<string, string> = {}) => ({
    method: 'MOVE',
    url: `${SESSION}/.file`,
    headers: {
      ...BASE_HEADERS, Destination: `${FILES}/dir/a.md`, 'OC-Total-Length': '5', 'OC-Checksum': await checksum(), ...extra,
    },
  });
  const methods = () => sent().map((r) => `${r.method} ${r.url}`);

  it('sends session, chunks, parents, MOVE, PROPPATCH and the checksum PROPFIND in that order', async () => {
    serve((req) => ({ status: req.method === 'PROPFIND' || req.method === 'PROPPATCH' ? 207 : 201 }));
    await client().uploadChunked('dir/a.md', DATA, 2, { mtime: MTIME_MS, ctime: CTIME_MS, ifMatchEtag: 'e1' });
    const all = sent();
    expect(all.slice(0, 4)).toEqual([sessionMkcol, chunk(0, 'he'), chunk(2, 'll'), chunk(4, 'o')]);
    expect(methods().slice(4)).toEqual([
      `MKCOL ${FILES}`,
      `MKCOL ${FILES}/dir`,
      `MOVE ${SESSION}/.file`,
      `PROPPATCH ${FILES}/dir/a.md`,
      `PROPFIND ${FILES}/dir/a.md`,
    ]);
    expect(all[6]).toEqual(await move({ 'If-Match': '"e1"', 'X-OC-MTime': '1700000100', 'X-OC-CTime': '1700000000' }));
    expect(all[7].body).toContain('<d:lastmodified>1700000100</d:lastmodified><nc:creation_time>1700000000</nc:creation_time>');
  });

  it('sends no optional header and no PROPPATCH without options', async () => {
    serve((req) => ({ status: req.method === 'PROPFIND' ? 207 : 201 }));
    await client().uploadChunked('dir/a.md', DATA, 1024);
    expect(sent().find((r) => r.method === 'MOVE')).toEqual(await move());
    expect(sent().filter((r) => r.method === 'PROPPATCH')).toHaveLength(0);
  });

  it('removes the session after a failed session MKCOL', async () => {
    serve((req) => ({ status: req.url === SESSION && req.method === 'MKCOL' ? 507 : 201 }));
    const err = await rejection(client().uploadChunked('dir/a.md', DATA, 1024)) as NetworkError;
    expect(err.status).toBe(507);
    expect(sent()).toEqual([sessionMkcol, cleanup]);
  });

  it('stops at the first failed chunk and removes the session', async () => {
    serve((req) => ({ status: req.method === 'PUT' ? 500 : 201 }));
    const err = await rejection(client().uploadChunked('dir/a.md', DATA, 2)) as NetworkError;
    expect(err.status).toBe(500);
    expect(sent()).toEqual([sessionMkcol, chunk(0, 'he'), cleanup]);
  });

  it('maps a 412 MOVE to PreconditionFailedError and removes the session', async () => {
    serve((req) => ({ status: req.method === 'MOVE' ? 412 : 201 }));
    expect(await rejection(client().uploadChunked('dir/a.md', DATA, 1024))).toBeInstanceOf(PreconditionFailedError);
    expect(sent().at(-1)).toEqual(cleanup);
  });

  for (const status of [404, 409]) {
    it(`reports the parent that could not be created when the MOVE answers ${status}`, async () => {
      serve((req) => {
        if (req.method === 'MOVE') return { status };
        return { status: req.url === `${FILES}/dir` ? 403 : 201 };
      });
      expect(await rejection(client().uploadChunked('dir/a.md', DATA, 1024))).toBeInstanceOf(RemoteDirCreateError);
      expect(sent().at(-1)).toEqual(cleanup);
    });

    it(`reports a ${status} MOVE as itself when the parents exist`, async () => {
      serve((req) => ({ status: req.method === 'MOVE' ? status : 201 }));
      const err = await rejection(client().uploadChunked('dir/a.md', DATA, 1024)) as NetworkError;
      expect([err.status, err.method]).toEqual([status, 'MOVE']);
    });
  }

  it('reports another failed MOVE as itself even when a parent could not be created', async () => {
    serve((req) => {
      if (req.method === 'MOVE') return { status: 507 };
      return { status: req.url === `${FILES}/dir` ? 403 : 201 };
    });
    const err = await rejection(client().uploadChunked('dir/a.md', DATA, 1024)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.status).toBe(507);
  });

  it('removes the session when the checksum of the assembled file differs', async () => {
    serve((req) => (req.method === 'PROPFIND' ? { status: 207, text: 'SHA256:00ff' } : { status: 201 }));
    const err = await rejection(client().uploadChunked('dir/a.md', DATA, 1024)) as NetworkError;
    expect([err.status, err.body]).toEqual([0, 'Checksum mismatch after chunked upload: dir/a.md']);
    expect(sent().at(-1)).toEqual(cleanup);
  });
});
