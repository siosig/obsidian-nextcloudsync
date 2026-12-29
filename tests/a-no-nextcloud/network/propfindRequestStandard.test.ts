// The exact PROPFIND requests of StandardWebDAVClient: URL, method, header names/values/order and body,
// compared byte for byte.
import { requestUrl } from 'obsidian';
import { describe, it, expect, beforeEach, type Mock } from '../../testkit';
import { StandardWebDAVClient } from '../../../src/network/StandardWebDAVClient';
import { DEFAULT_SETTINGS, DavSyncSettings, NetworkError, RemoteDirCreateError, ConflictError } from '../../../src/types';
import { ExternalPathError } from '../../../src/util/externalPath';

const mockRequestUrl = requestUrl as unknown as Mock;

const settings: DavSyncSettings = {
  ...DEFAULT_SETTINGS,
  serverUrl: 'https://nc/remote.php/dav/files/alice/',
  username: 'alice',
  deviceId: 'dev-1234',
};

const LISTING_BODY = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:getcontentlength/><d:getlastmodified/><d:resourcetype/></d:prop></d:propfind>';
const EMPTY_CHECK_BODY = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>';

function expected(url: string, depth: string, body: string): string {
  return JSON.stringify({
    url,
    method: 'PROPFIND',
    headers: {
      Authorization: `Basic ${btoa('alice:app-pw')}`,
      Depth: depth,
      'Content-Type': 'application/xml',
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
    },
    body,
    throw: false,
  });
}

const ROOT = 'https://nc/remote.php/dav/files/alice/Vault';

describe('StandardWebDAVClient PROPFIND requests', () => {
  const client = () => new StandardWebDAVClient(settings, () => 'app-pw', 'Vault');

  beforeEach(() => {
    mockRequestUrl.mockReset();
    mockRequestUrl.mockImplementation(() => Promise.resolve({ status: 404, text: '', json: {}, arrayBuffer: new ArrayBuffer(0), headers: {} }));
  });

  it('statFile sends a Depth:0 listing body', async () => {
    await client().statFile('My Notes');
    expect(mockRequestUrl.mock.calls).toHaveLength(1);
    expect(JSON.stringify(mockRequestUrl.mock.calls[0][0])).toBe(expected(`${ROOT}/My%20Notes`, '0', LISTING_BODY));
  });

  it('getFiles sends a Depth:1 listing body', async () => {
    await client().getFiles('My Notes');
    expect(mockRequestUrl.mock.calls).toHaveLength(1);
    expect(JSON.stringify(mockRequestUrl.mock.calls[0][0])).toBe(expected(`${ROOT}/My%20Notes`, '1', LISTING_BODY));
  });

  it('getDirectories sends a Depth:1 listing body', async () => {
    await client().getDirectories('My Notes');
    expect(mockRequestUrl.mock.calls).toHaveLength(1);
    expect(JSON.stringify(mockRequestUrl.mock.calls[0][0])).toBe(expected(`${ROOT}/My%20Notes`, '1', LISTING_BODY));
  });

  it('isRemoteDirEmpty asks for resourcetype only', async () => {
    await client().isRemoteDirEmpty('My Notes');
    expect(mockRequestUrl.mock.calls).toHaveLength(1);
    expect(JSON.stringify(mockRequestUrl.mock.calls[0][0])).toBe(expected(`${ROOT}/My%20Notes`, '1', EMPTY_CHECK_BODY));
  });
});

// Branches of the write operations that no other layer-a test drives.
describe('StandardWebDAVClient write operation branches', () => {
  const client = () => new StandardWebDAVClient(settings, () => 'app-pw', 'Vault');
  const answer = (status: number) => Promise.resolve({ status, text: '', json: {}, arrayBuffer: new ArrayBuffer(0), headers: {} });
  const sent = (method: string, url?: string) =>
    mockRequestUrl.mock.calls.filter((c) => c[0].method === method && (url === undefined || c[0].url === url));

  beforeEach(() => {
    mockRequestUrl.mockReset();
    mockRequestUrl.mockImplementation(() => answer(201));
  });

  it('createVaultRoot forgets the created folders when the vault folder was absent', async () => {
    const c = client();
    await c.createDirectory('a');
    expect(await c.createVaultRoot()).toBe('created');
    await c.createDirectory('a');
    expect(sent('MKCOL', `${ROOT}/a`)).toHaveLength(2);
  });

  it('deleteCollection treats 404 as already deleted', async () => {
    mockRequestUrl.mockImplementation(() => answer(404));
    await client().deleteCollection('a');
    expect(sent('DELETE')).toHaveLength(1);
  });

  it('deleteCollection rejects a failed DELETE', async () => {
    mockRequestUrl.mockImplementation(() => answer(500));
    await expect(client().deleteCollection('a')).rejects.toBeInstanceOf(NetworkError);
  });

  it('moveFile refuses an outside destination before reading the password', async () => {
    const c = new StandardWebDAVClient(settings, () => null, 'Vault');
    await expect(c.moveFile('a.md', 'file:/tmp/b.md')).rejects.toBeInstanceOf(ExternalPathError);
  });

  it('moveFile passes on an unexpected folder preparation error without sending MOVE', async () => {
    const c = client();
    const cache = (c as unknown as { createdDirs: { ensure: () => Promise<void> } }).createdDirs;
    cache.ensure = () => Promise.reject(new Error('unexpected'));
    await expect(c.moveFile('a.md', 'dir/b.md')).rejects.toThrow('unexpected');
    expect(sent('MOVE')).toHaveLength(0);
  });

  it('moveFile reports a transport failure of the missing-parent retry and does not repeat MOVE', async () => {
    let mkcols = 0;
    mockRequestUrl.mockImplementation((params: { method: string }) => {
      if (params.method === 'MOVE') return answer(404);
      mkcols++;
      return mkcols === 1 ? answer(201) : Promise.reject(new Error('offline'));
    });
    await expect(client().moveFile('a.md', 'dir/b.md')).rejects.toBeInstanceOf(RemoteDirCreateError);
    expect(sent('MOVE')).toHaveLength(1);
  });

  it('moveFile reports an occupied destination as a conflict', async () => {
    mockRequestUrl.mockImplementation((params: { method: string }) => answer(params.method === 'MOVE' ? 412 : 201));
    await expect(client().moveFile('a.md', 'dir/b.md')).rejects.toBeInstanceOf(ConflictError);
  });

  it('moveFile reports the folder that could not be created when the retried MOVE still fails', async () => {
    mockRequestUrl.mockImplementation((params: { method: string }) => answer(params.method === 'MOVE' ? 404 : 403));
    await expect(client().moveFile('a.md', 'dir/b.md')).rejects.toBeInstanceOf(RemoteDirCreateError);
    expect(sent('MOVE')).toHaveLength(2);
  });

  it('remoteExists is false only for a 404', async () => {
    mockRequestUrl.mockImplementation(() => answer(404));
    expect(await client().remoteExists('a.md')).toBe(false);
  });

  it('getSyncToken is always null and sends nothing', async () => {
    expect(await client().getSyncToken()).toBeNull();
    expect(mockRequestUrl.mock.calls).toHaveLength(0);
  });

  it('a request is bounded by the configured network timeout', async () => {
    mockRequestUrl.mockImplementation(() => new Promise(() => undefined));
    const c = new StandardWebDAVClient({ ...settings, networkTimeoutSeconds: 0.01 }, () => 'app-pw', 'Vault');
    let guard: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      c.deleteCollection('a').then(() => 'resolved', (err: unknown) => (/timed out/.test(String(err)) ? 'timed out' : 'other')),
      new Promise((resolve) => { guard = setTimeout(() => resolve('unbounded'), 500); }),
    ]);
    clearTimeout(guard);
    expect(outcome).toBe('timed out');
  });
});
