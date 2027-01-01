// Files outside the vault (docs/spec.md §9.3b): a server entry whose vault-relative path starts with "file:" must never
// be downloaded, changed or deleted, because Obsidian resolves such a path to a real file anywhere on the device.
// The entry is prepared and inspected with raw WebDAV requests, since the plugin's own client refuses these paths.
import { requestUrl, RequestUrlResponse } from 'obsidian';
import { it, expect, beforeAll, afterAll } from '../../testkit';
import { NextcloudClient } from '../../../src/network/NextcloudClient';
import { encodeRemoteUrl } from '../../../src/network/remotePath';
import { authHeaderOf, baseUrlOf } from '../support/clientFactory';
import { makeDevice } from '../support/engineDevice';
import { describeLive } from '../support/env';
import { cleanupWorkspace, IsolatedWorkspace } from '../support/isolation';
import { mirror } from '../support/mirrorTestKit';
import { setupWorkspace } from '../support/workspace';

const REMOTE_CONTENT = 'server content under the file: name\n';
const CONTROL_CONTENT = 'ordinary file next to the file: entry\n';

describeLive('Layer B: a server entry under a file: path (engine)', (getEnv) => {
  const unique = `ext-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const collection = `file:/${unique}`;
  const entry = `${collection}/a.md`;
  let ws: IsolatedWorkspace;
  let client: NextcloudClient;

  // `rel` is relative to the sync target.
  function dav(method: string, rel: string, body?: string): Promise<RequestUrlResponse> {
    const env = getEnv();
    const headers: Record<string, string> = { Authorization: authHeaderOf(env), 'Cache-Control': 'no-cache' };
    if (method === 'PROPFIND') headers.Depth = '1';
    return requestUrl({
      url: encodeRemoteUrl(baseUrlOf(env), `${ws.remoteBase}/${rel}`),
      method,
      headers,
      body,
      throw: false,
    });
  }

  // Decoded hrefs of a collection and its direct children; the collection itself comes first.
  async function listing(rel: string): Promise<string[]> {
    const res = await dav('PROPFIND', rel);
    if (res.status !== 207) throw new Error(`PROPFIND "${rel}" answered ${res.status}`);
    return [...res.text.matchAll(/<(?:\w+:)?href>([^<]*)<\/(?:\w+:)?href>/g)]
      .map((m) => decodeURIComponent(m[1]).replace(/\/+$/, ''));
  }

  async function serverState(): Promise<Record<string, unknown>> {
    const file = await dav('GET', entry);
    return {
      status: file.status,
      content: file.text,
      etag: file.headers.etag,
      parent: await listing('file:'),
      children: await listing(collection),
    };
  }

  async function remove(rel: string): Promise<void> {
    const res = await dav('DELETE', rel);
    if (res.status >= 300 && res.status !== 404) throw new Error(`DELETE "${rel}" answered ${res.status}`);
  }

  beforeAll(async () => {
    const s = await setupWorkspace(getEnv());
    ws = s.ws;
    client = s.client;
  }, 60_000);

  afterAll(async () => {
    if (!ws) return;
    try {
      await remove(collection);
      // The parent goes only when nothing else is left in it.
      if ((await dav('PROPFIND', 'file:')).status !== 404 && (await listing('file:')).length === 1) {
        await remove('file:');
      }
    } finally {
      await cleanupWorkspace(client, ws);
    }
  }, 60_000);

  it('[SPEC:EXT-B1-1] two syncs and a mirror leave the entry unchanged and create nothing in the vault', async () => {
    expect((await dav('MKCOL', 'file:')).status).toBe(201);
    expect((await dav('MKCOL', collection)).status).toBe(201);
    expect((await dav('PUT', entry, REMOTE_CONTENT)).status).toBe(201);
    // Shows that the syncs below really list and download from this folder.
    expect((await dav('PUT', 'control.md', CONTROL_CONTENT)).status).toBe(201);
    const before = await serverState();
    expect(before).toMatchObject({ status: 200, content: REMOTE_CONTENT });

    const d = makeDevice(getEnv(), ws.remoteBase, 'e2edevexternal');
    const errorCounts: number[] = [];
    for (let i = 0; i < 2; i++) {
      await d.sync();
      errorCounts.push(d.engine.getLastSessionSummary()!.errorCount);
    }
    const { result } = await mirror(d);

    expect(errorCounts).toEqual([0, 0]);
    expect(result.errors).toEqual([]);
    expect(d.vault.readLocal('control.md')).toBe(CONTROL_CONTENT);
    expect(d.vault.vault.getFiles().map((f) => f.path).filter((p) => p.startsWith('file:'))).toEqual([]);
    expect(d.vault.folderExists('file:')).toBe(false);
    expect(await serverState()).toEqual(before);
  }, 120_000);
});
