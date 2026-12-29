// Engine-level tests for an upload over the request ceiling (docs/spec.md §9.4b). A local file over the ceiling is sent only by
// chunked upload, in chunks of min(10 MiB, ceiling), even when it is under the chunking threshold; it never falls back to one
// PUT, not even after a chunk failed. Without chunked upload (plain WebDAV, or Nextcloud without account DAV) it is a ceiling
// skip: counted, logged, not an error and not retried. A file at or under the ceiling is uploaded as before. Runs the real
// SyncEngine over the shared in-memory vault and range-capable fake server; the fake `uploadChunked` records every chunk as a
// CHUNK request and the fake `uploadFile` records a PUT.
import { describe, it, expect, beforeEach, doubles } from '../../testkit';
import { NetworkError } from '../../../src/types';
import { sha256 } from '../../../src/util/hash';
import { AT, CEILING_MB, OVER, PROBE_BODY, PROBE_PATH, buildRangedWorld } from '../support/rangedWorld';
import type { RangedWorld, RangedWorldInput, RecordedRequest } from '../support/rangedWorld';
import { Notice } from '../support/obsidian';

const enc = new TextEncoder();
const hashOf = (s: string): Promise<string> => sha256(enc.encode(s).buffer as ArrayBuffer);

const BIG = 'big.bin';
// floor(0.001 x 1048576) = 1048 bytes: the ceiling and the chunk size. OVER (3000 bytes) is three chunks.
const CEILING_BYTES = 1048;
const OVER_CHUNKS = [1048, 1048, 904];
const LOCAL_MTIME = 1_000;
// 1500 bytes: over the ceiling (1048) and under a "Maximum file size" of 0.002 MB (2097 bytes). Two chunks: 1048 and 452.
const MID = 'm'.repeat(1500);
const MID_CHUNKS = [1048, 452];
const FILE_LIMIT_MB = 0.002;
const PROBE_SEED = { path: PROBE_PATH, body: PROBE_BODY };

// A ceiling of 10.5 MB is 11010048 bytes, more than 10 MiB (10485760): the chunk size is capped at 10 MiB.
const MIB = 1048576;
const BIG_CEILING_MB = 10.5;
const BIG_CEILING_BYTES = Math.floor(BIG_CEILING_MB * MIB);
const TEN_MIB = 10 * MIB;

// Obsidian's Notice mock accumulates across tests; every case starts from an empty list.
beforeEach(() => {
  (globalThis as { navigator?: unknown }).navigator ??= {};
  Notice.instances.length = 0;
});

function requestsOf(w: RangedWorld, kind: RecordedRequest['kind'], path?: string): RecordedRequest[] {
  return w.requests.filter(r => r.kind === kind && (path === undefined || r.path === path));
}

/** The size of every request of that kind for `path`, in the order the server received them. */
const sizesOf = (w: RangedWorld, kind: RecordedRequest['kind'], path: string): Array<number | undefined> =>
  requestsOf(w, kind, path).map(r => r.bytes);

const retryQueueOf = (w: RangedWorld): string[] => (w.engine as unknown as { retryQueue: string[] }).retryQueue;
const skipLines = (w: RangedWorld): string[] => w.logs.filter(l => l.startsWith('request-limit: skipped '));
const sizeLimitLines = (w: RangedWorld): string[] => w.logs.filter(l => l.startsWith('size-limit: skipped '));

function skipLine(sizeBytes: number, path: string): string {
  return `request-limit: skipped upload (${sizeBytes}B > ${CEILING_MB}MB, chunked-upload-unavailable) → ${path}`;
}

/** A deep copy that compares by value later; `undefined` (no such file or no such state) becomes `null`. */
const snapshot = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));

// The three shapes of an upload over the ceiling: a file the first sync finds (empty state), a new file of a later sync, and
// a tracked file whose local body changed while the remote body did not (the upload carries the remote ETag as If-Match).
type Shape = 'a new file in the first sync' | 'a new file in a later sync' | 'a changed tracked file';
const SHAPES: Shape[] = ['a new file in the first sync', 'a new file in a later sync', 'a changed tracked file'];

/** `path` holds OVER (3000 bytes, over the ceiling) locally, in the given shape. */
function shapeInput(shape: Shape, path: string = BIG): RangedWorldInput {
  switch (shape) {
    case 'a new file in the first sync':
      return { vault: [[path, OVER]] };
    case 'a new file in a later sync':
      return { vault: [[path, OVER]], state: [PROBE_SEED] };
    case 'a changed tracked file':
      return { vault: [[path, OVER]], remote: [[path, 'base']], state: [PROBE_SEED, { path, body: 'base' }] };
  }
}

/** The shape plus more local files and settings. Account DAV is on unless a test says otherwise, so chunked upload exists. */
function worldInput(shape: Shape, extra: RangedWorldInput = {}, path: string = BIG): RangedWorldInput {
  const base = shapeInput(shape, path);
  return {
    hasAccountDav: true, ...base, ...extra,
    vault: [...(base.vault ?? []), ...(extra.vault ?? [])],
  };
}

const buildShapeWorld = (shape: Shape, extra: RangedWorldInput = {}, path: string = BIG): Promise<RangedWorld> =>
  buildRangedWorld(worldInput(shape, extra, path));

type UploadOpts = { mtime?: number; ifMatchEtag?: string | null } | undefined;

// ---------------------------------------------------------------------------------------------------------------------
// With chunked upload: chunks of the ceiling, never one PUT
// ---------------------------------------------------------------------------------------------------------------------

describe.each(SHAPES)('[SPEC:RQC-18] %s over the ceiling, with chunked upload', (shape) => {
  it('[SPEC:RQC-18] is sent as chunks no larger than the ceiling, under the chunking threshold, and never as one PUT', async () => {
    const w = await buildShapeWorld(shape);

    await w.manual();

    // 3000 bytes against a ceiling of 1048: three chunks, the last one the remainder. The file is far under the chunking
    // threshold (tens of MB), so only the ceiling can have chosen the chunked route.
    expect(sizesOf(w, 'CHUNK', BIG)).toEqual(OVER_CHUNKS);
    for (const size of sizesOf(w, 'CHUNK', BIG)) expect(size).toBeLessThanOrEqual(CEILING_BYTES);
    expect(requestsOf(w, 'PUT')).toEqual([]);
    expect(w.client.uploadFile).not.toHaveBeenCalled();
    expect(requestsOf(w, 'GET', BIG)).toEqual([]);
    // One chunked upload of the whole body, with the chunk size the ceiling gives and the local mtime.
    expect(w.client.uploadChunked).toHaveBeenCalledTimes(1);
    const [path, data, chunkBytes, opts] = w.client.uploadChunked.mock.calls[0];
    expect(path).toBe(BIG);
    expect(data.byteLength).toBe(3000);
    expect(chunkBytes).toBe(CEILING_BYTES);
    expect(opts).toMatchObject({ mtime: LOCAL_MTIME });
    // The precondition of the tracked file travels with the chunked upload; a new file has none.
    expect((opts as UploadOpts)?.ifMatchEtag ?? null).toEqual(shape === 'a changed tracked file' ? expect.any(String) : null);
  });

  it('[SPEC:RQC-18] leaves the file uploaded: remote and state hold it, no skip, no error, no retry', async () => {
    const w = await buildShapeWorld(shape);
    const hash = await hashOf(OVER);

    await w.manual();

    expect(w.remote.get(BIG)?.body).toBe(OVER);
    expect(w.vault.get(BIG)?.body).toBe(OVER);
    expect(w.stateDB.getFile(BIG)).toMatchObject({
      path: BIG, localHash: hash, remoteId: hash, idType: 'sha256', size: 3000, isConflicted: false,
    });
    const summary = w.engine.getLastSessionSummary();
    expect(summary).toMatchObject({ uploadedCount: 1, errorCount: 0, retriedFiles: [], errors: [] });
    expect(summary?.ceilingSkippedPaths.size).toBe(0);
    expect(summary?.oversizeSkippedPaths.size).toBe(0);
    expect(skipLines(w)).toEqual([]);
    expect(retryQueueOf(w)).toEqual([]);
  });

  it('[SPEC:RQC-18] the file size limit is decided first: a file over it is a size-limit skip, one under it and over the ceiling is chunked', async () => {
    // big.bin (3000 bytes) is over "Maximum file size" (2097 bytes); mid.bin (1500 bytes) is under it but over the ceiling.
    const w = await buildShapeWorld(shape, { vault: [['mid.bin', MID]], settings: { maxFileSizeMB: FILE_LIMIT_MB } });

    await w.manual();

    expect(requestsOf(w, 'CHUNK', BIG)).toEqual([]);
    expect(requestsOf(w, 'PUT', BIG)).toEqual([]);
    expect(sizesOf(w, 'CHUNK', 'mid.bin')).toEqual(MID_CHUNKS);
    expect(requestsOf(w, 'PUT')).toEqual([]);
    const summary = w.engine.getLastSessionSummary();
    expect([...(summary?.oversizeSkippedPaths ?? [])]).toEqual([BIG]);
    expect(summary?.ceilingSkippedPaths.size).toBe(0);
    expect(summary).toMatchObject({ uploadedCount: 1, errorCount: 0 });
    expect(sizeLimitLines(w)).toEqual([`size-limit: skipped upload (3000B > ${FILE_LIMIT_MB}MB) → ${BIG}`]);
    expect(skipLines(w)).toEqual([]);
    expect(w.remote.get('mid.bin')?.body).toBe(MID);
    expect(w.remote.get(BIG)?.body).toBe(shape === 'a changed tracked file' ? 'base' : undefined);
  });
});

describe.each([['first', false], ['later', true]] as const)('[SPEC:RQC-18] uploads at or under the ceiling, with chunked upload (%s sync)', (_name, later) => {
  const input = (vault: Array<[string, string]>, extra: RangedWorldInput = {}): RangedWorldInput =>
    ({ vault, hasAccountDav: true, ...(later ? { state: [PROBE_SEED] } : {}), ...extra });

  it('[SPEC:RQC-18] decides per file: only the file over the ceiling is chunked, a file at the ceiling and a small one are one PUT', async () => {
    const w = await buildRangedWorld(input([[BIG, OVER], ['at.bin', AT], ['small.md', 'small']]));

    await w.manual();

    expect(sizesOf(w, 'CHUNK', BIG)).toEqual(OVER_CHUNKS);
    expect(requestsOf(w, 'CHUNK').every(r => r.path === BIG)).toBe(true);
    expect(requestsOf(w, 'PUT').map(r => `${r.path} ${r.bytes}`).sort()).toEqual(['at.bin 1048', 'small.md 5']);
    expect(w.client.uploadChunked).toHaveBeenCalledTimes(1);
    expect(w.client.uploadFile.mock.calls.map(c => c[0]).sort()).toEqual(['at.bin', 'small.md']);
    expect(w.engine.getLastSessionSummary()).toMatchObject({ uploadedCount: 3, errorCount: 0 });
    expect(w.engine.getLastSessionSummary()?.ceilingSkippedPaths.size).toBe(0);
    expect(w.remote.get('at.bin')?.body).toBe(AT);
    expect(w.remote.get('small.md')?.body).toBe('small');
    expect(w.remote.get(BIG)?.body).toBe(OVER);
  });

  it('[SPEC:RQC-18] a ceiling of 0 means no ceiling: the same body is one PUT and no chunk', async () => {
    const w = await buildRangedWorld(input([[BIG, OVER]], { settings: { maxRequestSizeMB: 0 } }));

    await w.manual();

    expect(sizesOf(w, 'PUT', BIG)).toEqual([3000]);
    expect(requestsOf(w, 'CHUNK')).toEqual([]);
    expect(w.client.uploadChunked).not.toHaveBeenCalled();
    expect(w.engine.getLastSessionSummary()).toMatchObject({ uploadedCount: 1, errorCount: 0 });
    expect(w.engine.getLastSessionSummary()?.ceilingSkippedPaths.size).toBe(0);
    expect(w.remote.get(BIG)?.body).toBe(OVER);
  });

  it('[SPEC:RQC-18] the chunk size is capped at 10 MiB when the ceiling is larger', async () => {
    // The body is one byte over the 10.5 MB ceiling, so it is chunked; the chunk is min(10 MiB, ceiling) = 10 MiB.
    const body = 'c'.repeat(BIG_CEILING_BYTES + 1);
    const w = await buildRangedWorld(input([[BIG, body]], { settings: { maxRequestSizeMB: BIG_CEILING_MB } }));

    await w.manual();

    expect(sizesOf(w, 'CHUNK', BIG)).toEqual([TEN_MIB, BIG_CEILING_BYTES + 1 - TEN_MIB]);
    expect(requestsOf(w, 'PUT')).toEqual([]);
    expect(w.client.uploadChunked.mock.calls.map(c => c[2])).toEqual([TEN_MIB]);
    expect(w.engine.getLastSessionSummary()).toMatchObject({ uploadedCount: 1, errorCount: 0 });
    expect(w.remote.get(BIG)?.body).toBe(body);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A chunk failure is an error, never a switch to one PUT
// ---------------------------------------------------------------------------------------------------------------------

describe.each(SHAPES)('[SPEC:RQC-18] %s over the ceiling, when the chunked upload fails', (shape) => {
  /** Syncs once with the first chunked upload failing, then once more with the real fake server. */
  async function failThenRetry(fail: (path: string, w: RangedWorld) => Promise<void>): Promise<{
    w: RangedWorld; remoteBefore: unknown; stateBefore: unknown;
  }> {
    const w = await buildShapeWorld(shape);
    const remoteBefore = snapshot(w.remote.get(BIG));
    const stateBefore = snapshot(w.stateDB.getFile(BIG));
    w.client.uploadChunked.mockImplementationOnce(async (path: string): Promise<void> => { await fail(path, w); });
    await w.manual();
    return { w, remoteBefore, stateBefore };
  }

  const expectNoOnePut = (w: RangedWorld): void => {
    expect(requestsOf(w, 'PUT')).toEqual([]);
    expect(w.client.uploadFile).not.toHaveBeenCalled();
    expect(w.client.uploadChunked).toHaveBeenCalledTimes(1);
  };

  const expectConvergedAfterRetry = async (w: RangedWorld, chunksOfFirstSync: number[]): Promise<void> => {
    const hash = await hashOf(OVER);
    await w.manual();

    // The next sync sends the whole file in chunks again, still without one PUT.
    expect(sizesOf(w, 'CHUNK', BIG)).toEqual([...chunksOfFirstSync, ...OVER_CHUNKS]);
    expect(requestsOf(w, 'PUT')).toEqual([]);
    expect(w.client.uploadFile).not.toHaveBeenCalled();
    expect(w.engine.getLastSessionSummary()).toMatchObject({ uploadedCount: 1, errorCount: 0, errors: [] });
    expect(w.engine.getLastSessionSummary()?.ceilingSkippedPaths.size).toBe(0);
    expect(w.remote.get(BIG)?.body).toBe(OVER);
    expect(w.stateDB.getFile(BIG)).toMatchObject({ path: BIG, localHash: hash, remoteId: hash, size: 3000, isConflicted: false });
  };

  it('[SPEC:RQC-18] a network error after the first chunk is an error queued for retry, not a PUT', async () => {
    const { w, remoteBefore, stateBefore } = await failThenRetry(async (path, world) => {
      world.requests.push({ kind: 'CHUNK', path, bytes: CEILING_BYTES });
      throw new NetworkError(503, '', 'PUT');
    });

    // Only the chunk that went out before the failure is on the wire: no PUT replaces the rest of the file.
    expect(sizesOf(w, 'CHUNK', BIG)).toEqual([CEILING_BYTES]);
    expectNoOnePut(w);
    const summary = w.engine.getLastSessionSummary();
    expect(summary).toMatchObject({ errorCount: 1, uploadedCount: 0 });
    expect(summary?.errors.map(e => e.path)).toEqual([BIG]);
    expect(retryQueueOf(w)).toEqual([BIG]);
    // It is a failure, not a skip: not counted as a ceiling skip, and neither the server nor the state moved.
    expect(summary?.ceilingSkippedPaths.size).toBe(0);
    expect(skipLines(w)).toEqual([]);
    expect(snapshot(w.remote.get(BIG))).toEqual(remoteBefore);
    expect(snapshot(w.stateDB.getFile(BIG))).toEqual(stateBefore);
    expect(w.vault.get(BIG)?.body).toBe(OVER);

    await expectConvergedAfterRetry(w, [CEILING_BYTES]);
  });

  it('[SPEC:RQC-18] an error that is not a network error is an error too, not a PUT', async () => {
    const { w, remoteBefore, stateBefore } = await failThenRetry(async () => { throw new Error('chunk assembly failed'); });

    expect(requestsOf(w, 'CHUNK', BIG)).toEqual([]);
    expectNoOnePut(w);
    const summary = w.engine.getLastSessionSummary();
    expect(summary).toMatchObject({ errorCount: 1, uploadedCount: 0 });
    expect(summary?.errors.map(e => e.path)).toEqual([BIG]);
    expect(summary?.ceilingSkippedPaths.size).toBe(0);
    expect(snapshot(w.remote.get(BIG))).toEqual(remoteBefore);
    expect(snapshot(w.stateDB.getFile(BIG))).toEqual(stateBefore);
    expect(w.vault.get(BIG)?.body).toBe(OVER);

    await expectConvergedAfterRetry(w, []);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Without chunked upload: a ceiling skip
// ---------------------------------------------------------------------------------------------------------------------

type NoChunkedUpload = Pick<RangedWorldInput, 'isNextcloud' | 'hasAccountDav'>;
// What a server without chunked upload looks like: plain WebDAV, and Nextcloud without account DAV (a public share).
const NO_CHUNKED_UPLOAD: Array<[string, NoChunkedUpload]> = [
  ['plain WebDAV (not Nextcloud)', { isNextcloud: false, hasAccountDav: false }],
  ['Nextcloud without account DAV', { isNextcloud: true, hasAccountDav: false }],
];

describe.each(NO_CHUNKED_UPLOAD)('[SPEC:RQC-18] a server without chunked upload: %s', (_name, features) => {
  describe.each(SHAPES)('%s over the ceiling', (shape) => {
    const build = (extra: RangedWorldInput = {}, path: string = BIG): Promise<RangedWorld> =>
      buildShapeWorld(shape, { ...features, ...extra }, path);

    it('[SPEC:RQC-18] is a ceiling skip: nothing is sent, nothing changes, no error, no retry', async () => {
      // A Markdown name makes the merge base and the history observable: a skip must touch neither.
      const path = 'big.md';
      const record = doubles.fn();
      const historyStore = { record, save: doubles.fn(async () => undefined), recent: doubles.fn(() => []) };
      const baseStore = {
        get: doubles.fn(() => undefined), set: doubles.fn(), delete: doubles.fn(), requestSave: doubles.fn(), flush: doubles.fn(async () => undefined),
      };
      const w = await build({ engineOptions: { historyStore, baseStore } }, path);
      const localBefore = snapshot(w.vault.get(path));
      const remoteBefore = snapshot(w.remote.get(path));
      const stateBefore = snapshot(w.stateDB.getFile(path));

      await w.manual();

      // Neither a whole body nor a chunk travels, and the file is never handed to the client.
      expect(requestsOf(w, 'PUT')).toEqual([]);
      expect(requestsOf(w, 'CHUNK')).toEqual([]);
      expect(requestsOf(w, 'GET', path)).toEqual([]);
      expect(w.client.uploadFile).not.toHaveBeenCalled();
      expect(w.client.uploadChunked).not.toHaveBeenCalled();
      // Counted as a ceiling skip (not a size-limit skip); not an error and not queued for a retry.
      const summary = w.engine.getLastSessionSummary();
      expect(summary).toMatchObject({ errorCount: 0, uploadedCount: 0, retriedFiles: [], errors: [] });
      expect([...(summary?.ceilingSkippedPaths ?? [])]).toEqual([path]);
      expect(summary?.oversizeSkippedPaths.size).toBe(0);
      expect(retryQueueOf(w)).toEqual([]);
      expect(skipLines(w)).toEqual([skipLine(3000, path)]);
      expect(sizeLimitLines(w)).toEqual([]);
      // The local file, the server and the state are what they were; history and merge base were not touched.
      expect(snapshot(w.vault.get(path))).toEqual(localBefore);
      expect(snapshot(w.remote.get(path))).toEqual(remoteBefore);
      expect(snapshot(w.stateDB.getFile(path))).toEqual(stateBefore);
      expect(record.mock.calls.filter(c => c[0] === path)).toEqual([]);
      expect(baseStore.set).not.toHaveBeenCalled();
      expect(baseStore.delete).not.toHaveBeenCalled();
    });

    it('[SPEC:RQC-18] the next sync skips it again with one log line per sync, still no error and no retry', async () => {
      const w = await build();

      await w.manual();
      await w.manual();

      expect(requestsOf(w, 'PUT')).toEqual([]);
      expect(requestsOf(w, 'CHUNK')).toEqual([]);
      expect(skipLines(w)).toEqual([skipLine(3000, BIG), skipLine(3000, BIG)]);
      expect(w.engine.getLastSessionSummary()).toMatchObject({ errorCount: 0, uploadedCount: 0, retriedFiles: [] });
      expect([...(w.engine.getLastSessionSummary()?.ceilingSkippedPaths ?? [])]).toEqual([BIG]);
      expect(retryQueueOf(w)).toEqual([]);
    });

    it('[SPEC:RQC-18] a ceiling of 0 sends the file in one PUT in the next sync and the state converges', async () => {
      const w = await build();
      await w.manual();
      expect(requestsOf(w, 'PUT')).toEqual([]);
      const hash = await hashOf(OVER);

      // The user sets "Maximum request size (MB)" to 0 in the same settings object; the same engine syncs again.
      w.settings.maxRequestSizeMB = 0;
      await w.manual();

      expect(sizesOf(w, 'PUT', BIG)).toEqual([3000]);
      expect(requestsOf(w, 'CHUNK')).toEqual([]);
      expect(w.remote.get(BIG)?.body).toBe(OVER);
      expect(w.stateDB.getFile(BIG)).toMatchObject({ path: BIG, localHash: hash, size: 3000, isConflicted: false });
      const summary = w.engine.getLastSessionSummary();
      expect(summary).toMatchObject({ uploadedCount: 1, errorCount: 0 });
      expect(summary?.ceilingSkippedPaths.size).toBe(0);
      expect(skipLines(w)).toEqual([skipLine(3000, BIG)]);
    });
  });

  it('[SPEC:RQC-18] a file at the ceiling is still one PUT, as before', async () => {
    const w = await buildRangedWorld({ vault: [['at.bin', AT], ['small.md', 'small']], ...features });

    await w.manual();

    expect(requestsOf(w, 'PUT').map(r => `${r.path} ${r.bytes}`).sort()).toEqual(['at.bin 1048', 'small.md 5']);
    expect(requestsOf(w, 'CHUNK')).toEqual([]);
    expect(w.client.uploadChunked).not.toHaveBeenCalled();
    expect(w.engine.getLastSessionSummary()).toMatchObject({ uploadedCount: 2, errorCount: 0 });
    expect(w.engine.getLastSessionSummary()?.ceilingSkippedPaths.size).toBe(0);
    expect(skipLines(w)).toEqual([]);
  });
});
