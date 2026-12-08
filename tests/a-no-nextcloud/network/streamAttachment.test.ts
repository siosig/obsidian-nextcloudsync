import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NextcloudClient } from '../../../src/network/NextcloudClient';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { SyncJournal } from '../../../src/sync/session/SyncJournal';
import { EXPECT_ABSENT, EXPECT_OVERWRITE } from '../../../src/sync/transfer/localExpectation';
import { DEFAULT_SETTINGS, type FileState, type RemoteFileInfo } from '../../../src/types';
import { downloadAttachmentRanges } from '../../../src/network/streamAttachment';
import { LocalAdapter, tmpPathFor } from '../../../src/data/LocalAdapter';
import { type DataAdapter, type RequestUrlParam, type RequestUrlResponse } from 'obsidian';

const file: RemoteFileInfo = {
  path: 'keynote.webm', size: 106_909_836, checksum: null, etag: 'revision-1', fileId: null, lastModified: 1,
};
const url = 'https://dav.example/vault/keynote.webm';

describe('Chunked attachment downloads', () => {
  it('writes a 106,909,836-byte attachment to disk in verified 1 MiB ranges', async () => {
    const sourceHash = createHash('sha256');
    const savedHash = createHash('sha256');
    let saved = 0;
    let writes = 0;
    const dir = await mkdtemp(join(tmpdir(), 'obsidian-stream-'));
    const adapter = {
      exists: async (p: string) => (await stat(join(dir, p)).catch(() => null)) !== null,
      writeBinary: async (p: string, b: ArrayBuffer) => { await writeFile(join(dir, p), new Uint8Array(b)); },
      appendBinary: async (p: string, b: ArrayBuffer) => {
        assert.ok(b.byteLength <= 1024 * 1024);
        saved += b.byteLength;
        writes++;
        savedHash.update(new Uint8Array(b));
        await appendFile(join(dir, p), new Uint8Array(b));
      },
      stat: async (p: string) => {
        const result = await stat(join(dir, p)).catch(() => null);
        return result && { size: result.size, mtime: result.mtimeMs };
      },
      rename: async (p: string, q: string) => { await rename(join(dir, p), join(dir, q)); },
      remove: async (p: string) => { await rm(join(dir, p)); },
    } as unknown as DataAdapter;
    const vault = new LocalAdapter(adapter);
    const journal = new SyncJournal({});
    const tracked = new Map<string, FileState>();
    const settings = { ...DEFAULT_SETTINGS, serverUrl: 'https://dav.example/vault', maxFileSizeMB: 20, downloadLargeAttachmentsInChunks: true };
    const engine = new SyncEngine({
      settings, configDir: '.obsidian', localAdapter: vault,
      stateDB: { getFile: (p: string) => tracked.get(p), setFile: (f: FileState) => tracked.set(f.path, f) },
    } as never);
    const client = new NextcloudClient(settings, () => 'test');
    engine['client'] = client;
    let requests = 0;
    Object.assign(client, { req: async (params: RequestUrlParam) => {
      const end = Math.min(saved + 1024 * 1024, file.size) - 1;
      assert.equal(params.url, url);
      assert.equal(params.headers?.Range, `bytes=${saved}-${end}`);
      assert.equal(params.headers?.['If-Match'], '"revision-1"');
      const bytes = new Uint8Array(end - saved + 1).fill(++requests);
      sourceHash.update(bytes);
      return { status: 206, headers: { 'Content-Range': `bytes ${saved}-${end}/${file.size}` }, arrayBuffer: bytes.buffer };
    } });
    try {
      const skipped = journal.newSummary();
      await engine['downloadFile'](file, 'revision-1', 'etag', skipped, EXPECT_ABSENT);
      assert.ok(skipped.oversizeSkippedPaths.has(file.path));
      assert.equal(requests, 0);
      expect(await readdir(dir)).toEqual([]);
      settings.maxFileSizeMB = 0;
      const summary = journal.newSummary();
      await engine['downloadFile'](file, 'revision-1', 'etag', summary, EXPECT_ABSENT);
      assert.equal(summary.downloadedCount, 1);
      assert.equal(requests, 102);
      const expected = sourceHash.digest('hex');
      assert.equal(saved, file.size);
      assert.equal(writes, 102);
      assert.equal(savedHash.digest('hex'), expected);
      assert.equal(tracked.get(file.path)?.localHash, expected);
      const onDisk = createHash('sha256');
      for await (const data of createReadStream(join(dir, file.path))) onDisk.update(data);
      assert.equal(onDisk.digest('hex'), expected);
      expect(await readdir(dir)).toEqual([file.path]);
    } finally {
      vault.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['default settings', DEFAULT_SETTINGS.downloadLargeAttachmentsInChunks, file.path, file.size],
    ['exactly 20 MiB', true, file.path, 20 * 1024 * 1024],
    ['a Markdown file', true, 'note.md', file.size],
    ['an auto-merge file', true, 'example.txt', file.size],
    ['a config file', true, '.obsidian/settings.json', file.size],
  ] as const)('uses the ordinary download for %s', async (_case, enabled, path, size) => {
    const settings = { ...DEFAULT_SETTINGS, downloadLargeAttachmentsInChunks: enabled, maxFileSizeMB: 0, autoMergeFileTypes: ['txt'] };
    const engine = new SyncEngine({ settings, configDir: '.obsidian' } as never);
    const client = new NextcloudClient(settings, () => 'test');
    engine['client'] = client;
    const error = new Error('ordinary GET');
    const get = jest.spyOn(client, 'downloadFile').mockRejectedValue(error);
    await expect(engine['downloadFile']({ ...file, path, size }, 'revision-1', 'etag',
      new SyncJournal({}).newSummary(), EXPECT_ABSENT)).rejects.toBe(error);
    expect(get).toHaveBeenCalledWith(path);
  });

  it('uses range downloads for mirror overwrites', async () => {
    const settings = { ...DEFAULT_SETTINGS, downloadLargeAttachmentsInChunks: true, maxFileSizeMB: 0 };
    const engine = new SyncEngine({ settings, configDir: '.obsidian' } as never);
    const client = new NextcloudClient(settings, () => 'test');
    engine['client'] = client;
    const staged = jest.fn().mockRejectedValue(new Error('staged mirror'));
    Object.assign(engine['transfer']['deps'], { localAdapter: { importBinaryStream: staged } });
    const ordinary = jest.spyOn(client, 'downloadFile');
    await expect(engine['downloadFile'](file, 'revision-1', 'etag',
      new SyncJournal({}).newSummary(), EXPECT_OVERWRITE)).rejects.toThrow('staged mirror');
    expect(staged.mock.calls[0][5]).toBe(true);
    expect(ordinary).not.toHaveBeenCalled();
  });

  it('rejects full responses, wrong ranges, short bodies, and changed revisions', async () => {
    const remote = { ...file, size: 8 };
    const valid = { status: 206, headers: { 'Content-Range': 'bytes 0-7/8' }, arrayBuffer: new ArrayBuffer(8) };
    const invalidResponses: Pick<RequestUrlResponse, 'status' | 'arrayBuffer' | 'headers'>[] = [
      { ...valid, status: 200 },
      { ...valid, status: 412 },
      { ...valid, headers: { 'Content-Range': 'bytes 1-8/9' } },
      { ...valid, headers: { ...valid.headers, ETag: '"revision-2"' } },
      { ...valid, arrayBuffer: new ArrayBuffer(7) },
    ];
    for (const invalid of invalidResponses) {
      let writes = 0;
      await assert.rejects(downloadAttachmentRanges(url, 'Basic test', remote, async () => { writes++; }, async () => invalid));
      assert.equal(writes, 0);
    }
    await assert.rejects(downloadAttachmentRanges(url, 'Basic test', { ...remote, checksum: 'bad' },
      async () => {}, async () => valid), /SHA-256/);
    for (const etag of [null, 'W/"revision-1"']) {
      await assert.rejects(downloadAttachmentRanges(url, 'Basic test', { ...remote, etag },
        async () => {}, async () => assert.fail('unexpected request')), /strong WebDAV ETag/);
    }
  });

  it('preserves the staged replacement if rename fails after removing the old file', async () => {
    const sizes = new Map<string, number>([[file.path, 12]]);
    const adapter = {
      exists: async (p: string) => sizes.has(p),
      writeBinary: async (p: string, b: ArrayBuffer) => { sizes.set(p, b.byteLength); },
      appendBinary: async (p: string, b: ArrayBuffer) => { sizes.set(p, sizes.get(p)! + b.byteLength); },
      stat: async (p: string) => sizes.has(p) ? { size: sizes.get(p) } : null,
      remove: async (p: string) => { sizes.delete(p); },
      rename: async () => { throw new Error('rename failed'); },
    } as unknown as DataAdapter;
    const vault = new LocalAdapter(adapter);
    try {
      await expect(vault.importBinaryStream(file.path, 3, 1, undefined, async append => {
        await append(new ArrayBuffer(3));
        return 'digest';
      }, true)).rejects.toThrow('rename failed');
      expect(sizes.get(tmpPathFor(file.path, '.download.ncs.tmp'))).toBe(3);
    } finally { vault.dispose(); }
  });

  it('cleans up an interrupted write, retries, and preserves a local file created mid-download', async () => {
    const sizes = new Map<string, number>();
    const adapter = {
      exists: async (p: string) => sizes.has(p),
      writeBinary: async (p: string, b: ArrayBuffer) => { sizes.set(p, b.byteLength); },
      appendBinary: async (p: string, b: ArrayBuffer) => { sizes.set(p, sizes.get(p)! + b.byteLength); },
      stat: async (p: string) => sizes.has(p) ? { size: sizes.get(p) } : null,
      remove: async (p: string) => { sizes.delete(p); },
      rename: async (p: string, q: string) => { assert.ok(!sizes.has(q)); sizes.set(q, sizes.get(p)!); sizes.delete(p); },
    } as unknown as DataAdapter;
    const vault = new LocalAdapter(adapter);
    const bytes = new ArrayBuffer(3);
    try {
      await assert.rejects(vault.importBinaryStream(file.path, 3, 1, undefined, async append => {
        await append(bytes);
        throw new Error('connection lost');
      }), /connection lost/);
      assert.equal(sizes.size, 0);

      assert.equal(await vault.importBinaryStream(file.path, 3, 1, undefined, async append => {
        await append(bytes);
        sizes.set(file.path, 12); // The user creates a local file during the download.
        return 'digest';
      }), null);
      assert.deepEqual([...sizes], [[file.path, 12]]);

      await assert.rejects(vault.importBinaryStream(file.path, 3, 1, undefined, async append => {
        await append(bytes);
        throw new Error('interrupted overwrite');
      }, true), /interrupted overwrite/);
      assert.deepEqual([...sizes], [[file.path, 12]]);
      assert.equal(await vault.importBinaryStream(file.path, 3, 1, undefined, async append => {
        await append(bytes);
        return 'replacement';
      }, true), 'replacement');
      assert.deepEqual([...sizes], [[file.path, 3]]);

      sizes.delete(file.path);
      assert.equal(await vault.importBinaryStream(file.path, 3, 1, undefined, async append => {
        await append(bytes);
        return 'digest';
      }), 'digest');
      assert.deepEqual([...sizes], [[file.path, 3]]);
    } finally {
      vault.dispose();
    }
  });
});
