// Engine-level tests for the request size ceiling on downloads (docs/spec.md §9.4b): a file over `maxRequestSizeMB` is fetched
// block by block with Range into a temporary file and replaced in one step, a file at or under it (or any file with the ceiling 0)
// travels as one GET exactly as before, and the write keeps every guarantee of a single GET. Runs the real SyncEngine over the
// shared in-memory vault and range-capable fake server.
import { describe, it, expect, beforeEach, doubles } from '../../testkit';
import { tmpPathFor } from '../../../src/data/LocalAdapter';
import { ByteSemaphore } from '../../../src/util/ConcurrencyLimiter';
import { sha256 } from '../../../src/util/hash';
import {
  AT, CEILING_MB, OVER, PROBE_PATH, PROBE_BODY, buildRangedWorld,
} from '../support/rangedWorld';
import type { RangedWorld, RangedWorldInput, RecordedRequest } from '../support/rangedWorld';

const enc = new TextEncoder();
const hashOf = (s: string): Promise<string> => sha256(enc.encode(s).buffer as ArrayBuffer);

// floor(0.001 x 1048576): the ceiling, the block and the chunk size of these tests.
const BLOCK = 1048;
// The blocks of OVER (3000 bytes): 1048 + 1048 + 904.
const OVER_RANGES = ['bytes=0-1047', 'bytes=1048-2095', 'bytes=2096-2999'];
const LOCAL_MTIME = 1_000;
const REMOTE_MTIME = 7_000;
const EDIT_MTIME = 50_000;
const EDIT = 'edited by the user';

beforeEach(() => {
  (globalThis as { navigator?: unknown }).navigator ??= {};
});

function requestsOf(w: RangedWorld, kind: RecordedRequest['kind'], path?: string): RecordedRequest[] {
  return w.requests.filter(r => r.kind === kind && (path === undefined || r.path === path));
}

/** Runs `hook` right after the fake server answered each range request (before the engine sees the answer). */
function observeRanges(w: RangedWorld, hook: (path: string, start: number) => void): void {
  const real = w.client.getRange.getMockImplementation();
  if (!real) throw new Error('getRange has no implementation');
  w.client.getRange.mockImplementation(async (path, start, endInclusive, etag) => {
    const res = await real(path, start, endInclusive, etag);
    hook(path, start);
    return res;
  });
}

interface HistoryRow { path: string; op: string; detail: unknown }

/** A history store that keeps what the engine records, in the shape of SyncHistoryStore.record. */
function historyRecorder(): { rows: HistoryRow[]; store: Record<string, unknown> } {
  const rows: HistoryRow[] = [];
  const store = {
    record: (path: string, op: string, _at?: number, _message?: string, detail?: unknown): void => { rows.push({ path, op, detail }); },
    save: async (): Promise<void> => undefined,
    recent: (): unknown[] => [],
  };
  return { rows, store };
}

describe('[SPEC:RQC-6] a new file over the ceiling arrives in blocks', () => {
  it('[SPEC:RQC-6] arrives with one probe request and three range GETs, byte for byte, and no whole-body GET', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });

    await w.manual();

    expect(w.vault.get('big.bin')?.body).toBe(OVER);
    expect(requestsOf(w, 'RANGE', PROBE_PATH).map(r => r.range)).toEqual(['bytes=0-1']);
    const blocks = requestsOf(w, 'RANGE', 'big.bin');
    expect(blocks.map(r => r.range)).toEqual(OVER_RANGES);
    expect(blocks.map(r => r.bytes)).toEqual([1048, 1048, 904]);
    // If-Match carries the strong ETag of the listing.
    expect(blocks.map(r => r.ifMatch)).toEqual(['"big.bin-v1"', '"big.bin-v1"', '"big.bin-v1"']);
    expect(requestsOf(w, 'GET')).toEqual([]);
    expect(w.stagingLeft()).toEqual([]);
  });

  it('[SPEC:RQC-6] appends the blocks to the temporary file and moves it to the final path only after the last block', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });
    const seen: Array<{ start: number; targetPresent: boolean; staged: string[] }> = [];
    observeRanges(w, (path, start) => {
      if (path === 'big.bin' && start > 0) seen.push({ start, targetPresent: w.vault.has('big.bin'), staged: w.stagingLeft() });
    });

    await w.manual();

    // When blocks 1 and 2 are answered, the earlier blocks wait in the temporary file and the target does not exist yet.
    expect(seen).toEqual([
      { start: 1048, targetPresent: false, staged: [tmpPathFor('big.bin')] },
      { start: 2096, targetPresent: false, staged: [tmpPathFor('big.bin')] },
    ]);
    expect(w.vault.get('big.bin')?.body).toBe(OVER);
    expect(w.stagingLeft()).toEqual([]);
  });

  it('[SPEC:RQC-6] leaves nothing in the temporary files after the sync', async () => {
    const w = await buildRangedWorld({ remote: [['a/one.bin', OVER], ['a/two.bin', OVER], ['b/three.bin', OVER]] });

    await w.manual();

    expect(['a/one.bin', 'a/two.bin', 'b/three.bin'].map(p => w.vault.get(p)?.body)).toEqual([OVER, OVER, OVER]);
    expect(w.stagingLeft()).toEqual([]);
  });
});

describe('[SPEC:RQC-3] the ceiling is compared with the declared size', () => {
  it('[SPEC:RQC-3][SPEC:RQC-4] exactly the ceiling, and a smaller file, are single GETs with no probe and no Range request', async () => {
    const w = await buildRangedWorld({ remote: [['at.bin', AT], ['small.md', 'small body']] });

    await w.manual();

    expect(w.vault.get('at.bin')?.body).toBe(AT);
    expect(w.vault.get('small.md')?.body).toBe('small body');
    expect(requestsOf(w, 'GET').map(r => r.path).sort()).toEqual(['at.bin', 'small.md']);
    expect(requestsOf(w, 'RANGE')).toEqual([]);
    expect(w.stagingLeft()).toEqual([]);
  });

  it('[SPEC:RQC-3] one byte more than the ceiling is fetched in two blocks', async () => {
    const oneOver = 'b'.repeat(1049);
    const w = await buildRangedWorld({ remote: [['one-over.bin', oneOver]] });

    await w.manual();

    expect(w.vault.get('one-over.bin')?.body).toBe(oneOver);
    expect(requestsOf(w, 'RANGE', 'one-over.bin').map(r => r.range)).toEqual(['bytes=0-1047', 'bytes=1048-1048']);
    expect(requestsOf(w, 'GET')).toEqual([]);
  });

  it('[SPEC:RQC-3] the ceiling is read at every decision: a later sync with the ceiling 0 downloads in one GET', async () => {
    const changed = 'q'.repeat(3000);
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });
    await w.manual();
    expect(requestsOf(w, 'RANGE', 'big.bin')).toHaveLength(3);

    w.remote.set('big.bin', { body: changed, mtime: REMOTE_MTIME });
    w.settings.maxRequestSizeMB = 0;
    await w.manual();

    expect(w.vault.get('big.bin')?.body).toBe(changed);
    expect(requestsOf(w, 'GET', 'big.bin')).toHaveLength(1);
    expect(requestsOf(w, 'RANGE', 'big.bin')).toHaveLength(3);
  });
});

describe('[SPEC:RQC-4] with the ceiling 0 the requests are those of the previous version', () => {
  it('[SPEC:RQC-4] sends no probe and no Range request and downloads the file in one GET', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]], settings: { maxRequestSizeMB: 0 } });

    await w.manual();

    expect(w.vault.get('big.bin')?.body).toBe(OVER);
    expect(requestsOf(w, 'GET', 'big.bin')).toHaveLength(1);
    expect(requestsOf(w, 'RANGE')).toEqual([]);
    expect(w.localAdapter.beginStaging).not.toHaveBeenCalled();
    expect(w.stagingLeft()).toEqual([]);
  });
});

describe('[SPEC:RQC-15] a ranged write is recorded like a single GET', () => {
  async function downloadOnce(ceilingMB: number) {
    const history = historyRecorder();
    const w = await buildRangedWorld({
      remote: [['big.bin', OVER]], settings: { maxRequestSizeMB: ceilingMB }, engineOptions: { historyStore: history.store },
    });
    w.remote.get('big.bin')!.mtime = REMOTE_MTIME;
    await w.manual();
    return { w, history: history.rows.filter(r => r.path === 'big.bin') };
  }

  it('[SPEC:RQC-15] stores the streamed SHA-256, the remote mtime and the size, and the file keeps the remote mtime', async () => {
    const { w } = await downloadOnce(CEILING_MB);
    const overHash = await hashOf(OVER);

    expect(requestsOf(w, 'RANGE', 'big.bin')).toHaveLength(3);
    expect(w.vault.get('big.bin')).toEqual({ body: OVER, mtime: REMOTE_MTIME });
    expect(w.stateDB.getFile('big.bin')).toMatchObject({
      path: 'big.bin', localHash: overHash, remoteId: overHash, idType: 'sha256', size: 3000, mtime: REMOTE_MTIME,
      isConflicted: false,
    });
  });

  it('[SPEC:RQC-15] leaves the same state, history and download count as a single GET', async () => {
    const single = await downloadOnce(0);
    const ranged = await downloadOnce(CEILING_MB);
    const overHash = await hashOf(OVER);

    expect(requestsOf(single.w, 'GET', 'big.bin')).toHaveLength(1);
    expect(requestsOf(ranged.w, 'GET', 'big.bin')).toHaveLength(0);
    expect(ranged.w.engine.getLastSessionSummary()?.downloadedCount).toBe(1);
    expect(ranged.w.engine.getLastSessionSummary()?.downloadedCount).toBe(single.w.engine.getLastSessionSummary()?.downloadedCount);
    expect(ranged.w.stateDB.getFile('big.bin')).toEqual(single.w.stateDB.getFile('big.bin'));
    expect(ranged.history).toEqual([{
      path: 'big.bin', op: 'downloaded',
      detail: { localHash: overHash, remoteId: overHash, remoteIdType: 'sha256', localSize: 3000, remoteSize: 3000 },
    }]);
    expect(ranged.history).toEqual(single.history);
    expect(ranged.w.vault.get('big.bin')).toEqual(single.w.vault.get('big.bin'));
  });

  it('[SPEC:RQC-15] the next sync writes nothing, requests nothing and does not see the file as a local edit', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });
    w.remote.get('big.bin')!.mtime = REMOTE_MTIME;
    await w.manual();
    const requestsAfterFirst = w.requests.length;
    const stagingsAfterFirst = w.localAdapter.beginStaging.mock.calls.length;

    await w.manual();

    expect(w.requests).toHaveLength(requestsAfterFirst);
    expect(w.localAdapter.beginStaging.mock.calls).toHaveLength(stagingsAfterFirst);
    expect(w.localAdapter.atomicWriteBinary).not.toHaveBeenCalled();
    expect(requestsOf(w, 'PUT')).toEqual([]);
    expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 0, uploadedCount: 0, errorCount: 0 });
    expect(w.vault.get('big.bin')).toEqual({ body: OVER, mtime: REMOTE_MTIME });
    expect(w.remote.get('big.bin')?.body).toBe(OVER);
  });
});

describe('[SPEC:RQC-14] the local file is checked again before the ranged result replaces it', () => {
  it('[SPEC:RQC-14] a local file with the same content is not written and its state converges', async () => {
    // Without a checksum in the listing identity cannot be proved before the transfer, so the body is fetched, hashed and
    // compared with the local file. The remote id changed (the file was touched on the server) while the content did not.
    const w = await buildRangedWorld({
      vault: [['big.bin', OVER]], remote: [['big.bin', OVER]], noChecksum: true,
      state: [{ path: 'big.bin', body: OVER, remoteId: '"an-earlier-etag"', idType: 'etag' }],
    });
    w.remote.get('big.bin')!.mtime = REMOTE_MTIME;

    await w.manual();

    expect(requestsOf(w, 'RANGE', 'big.bin')).toHaveLength(3);
    // (The small probe file is also unproved without a checksum, so it may be fetched whole; the large file never is.)
    expect(requestsOf(w, 'GET', 'big.bin')).toEqual([]);
    expect(w.localAdapter.atomicWriteBinary).not.toHaveBeenCalled();
    // The local file is untouched: same mtime (no write, no vault event), nothing left in the temporary files.
    expect(w.vault.get('big.bin')).toEqual({ body: OVER, mtime: LOCAL_MTIME });
    expect(w.stagingLeft()).toEqual([]);
    expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 0, errorCount: 0 });
    expect(w.stateDB.getFile('big.bin')).toMatchObject({
      localHash: await hashOf(OVER), remoteId: '"big.bin-v1"', idType: 'etag', size: 3000, mtime: REMOTE_MTIME, isConflicted: false,
    });
  });

  it('[SPEC:RQC-14] a file created locally while a new file is in flight is kept, and the next sync resolves it as a conflict', async () => {
    const w = await buildRangedWorld({ remote: [['edit.bin', OVER]] });
    observeRanges(w, (path, start) => {
      if (path === 'edit.bin' && start === BLOCK) w.vault.set('edit.bin', { body: EDIT, mtime: EDIT_MTIME });
    });

    await w.manual();

    // Nothing is written over the new local file: it is kept, the temporary file is gone, and nothing is recorded.
    expect(requestsOf(w, 'RANGE', 'edit.bin')).toHaveLength(3);
    expect(w.vault.get('edit.bin')).toEqual({ body: EDIT, mtime: EDIT_MTIME });
    expect(w.stagingLeft()).toEqual([]);
    expect(w.localAdapter.atomicWriteBinary).not.toHaveBeenCalled();
    expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 0, errorCount: 0 });
    expect(w.stateDB.getFile('edit.bin')).toBeUndefined();

    // Both sides now hold a different file with no baseline: a conflict, decided by the latest mtime (the local edit).
    await w.manual();

    expect(w.vault.get('edit.bin')?.body).toBe(EDIT);
    expect(w.remote.get('edit.bin')?.body).toBe(EDIT);
    expect(requestsOf(w, 'PUT', 'edit.bin').length).toBeGreaterThan(0);
    expect(requestsOf(w, 'GET')).toEqual([]);
    expect(w.stagingLeft()).toEqual([]);
  });

  it('[SPEC:RQC-14] an edit saved to a tracked file while its update is in flight is kept, and the next sync resolves it as a conflict', async () => {
    const w = await buildRangedWorld({
      vault: [['edit.bin', 'base']], remote: [['edit.bin', OVER]], state: [{ path: 'edit.bin', body: 'base' }],
    });
    observeRanges(w, (path, start) => {
      if (path === 'edit.bin' && start === BLOCK) w.vault.set('edit.bin', { body: EDIT, mtime: EDIT_MTIME });
    });

    await w.manual();

    expect(requestsOf(w, 'RANGE', 'edit.bin')).toHaveLength(3);
    expect(w.vault.get('edit.bin')).toEqual({ body: EDIT, mtime: EDIT_MTIME });
    expect(w.stagingLeft()).toEqual([]);
    expect(w.localAdapter.atomicWriteBinary).not.toHaveBeenCalled();
    expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 0, errorCount: 0 });
    // The baseline is kept as it was: it still names the content both sides had.
    expect(w.stateDB.getFile('edit.bin')).toMatchObject({ localHash: await hashOf('base'), isConflicted: false });

    await w.manual();

    expect(w.vault.get('edit.bin')?.body).toBe(EDIT);
    expect(w.remote.get('edit.bin')?.body).toBe(EDIT);
    expect(requestsOf(w, 'PUT', 'edit.bin').length).toBeGreaterThan(0);
    expect(requestsOf(w, 'GET')).toEqual([]);
    expect(w.stagingLeft()).toEqual([]);
  });
});

describe('[SPEC:RQC-16] no merge base is kept for a body over the ceiling', () => {
  it('[SPEC:RQC-16] a ranged write drops the existing base and records none, while a file under the ceiling records one', async () => {
    const bases = new Map<string, string>([['note.md', 'old v1 body'], ['small.md', 's1']]);
    const baseStore = {
      get: doubles.fn((p: string) => bases.get(p)),
      set: doubles.fn((p: string, b: string) => { bases.set(p, b); }),
      delete: doubles.fn((p: string) => { bases.delete(p); }),
      requestSave: doubles.fn(),
      flush: doubles.fn(async () => undefined),
    };
    const overNote = 'm'.repeat(3000);
    const w = await buildRangedWorld({
      vault: [['note.md', 'old v1 body'], ['small.md', 's1']],
      remote: [['note.md', overNote], ['small.md', 's2 body']],
      state: [{ path: 'note.md', body: 'old v1 body' }, { path: 'small.md', body: 's1' }],
      engineOptions: { baseStore },
    });

    await w.manual();

    expect(requestsOf(w, 'RANGE', 'note.md')).toHaveLength(3);
    expect(requestsOf(w, 'GET').map(r => r.path)).toEqual(['small.md']);
    expect(w.vault.get('note.md')?.body).toBe(overNote);
    expect(bases.has('note.md')).toBe(false);
    expect(baseStore.delete).toHaveBeenCalledWith('note.md');
    expect(baseStore.set.mock.calls.filter(([p]) => p === 'note.md')).toEqual([]);
    // The control: the file under the ceiling got its new body as the base.
    expect(bases.get('small.md')).toBe('s2 body');
  });
});

describe('[SPEC:RQC-21] Mirror from remote and the delete-vs-edit restore write in ranges', () => {
  it('[SPEC:RQC-21] Mirror from remote replaces the local file with the ranged body, with no whole-body GET', async () => {
    // The probe file is tracked so the probe has a candidate even though Mirror does not list for a sync.
    const w = await buildRangedWorld({
      vault: [['big.bin', 'stale local content']], remote: [['big.bin', OVER]], state: [{ path: PROBE_PATH, body: PROBE_BODY }],
    });

    const plan = await w.engine.planRemoteMirror();
    expect(plan.ok).toBe(true);
    const result = await w.engine.applyRemoteMirror(plan);

    expect(result.errors).toEqual([]);
    expect(w.vault.get('big.bin')?.body).toBe(OVER);
    expect(requestsOf(w, 'RANGE', 'big.bin').map(r => r.range)).toEqual(OVER_RANGES);
    expect(requestsOf(w, 'GET')).toEqual([]);
    expect(w.stagingLeft()).toEqual([]);
  });

  it('[SPEC:RQC-21][SPEC:RQC-5] Mirror from remote on a vault with nothing recorded draws the probe candidate from its own listing', async () => {
    // No state and no sync before: the Mirror listing is the latest listing, so the probe file it holds is the candidate.
    const w = await buildRangedWorld({ vault: [['big.bin', 'stale local content']], remote: [['big.bin', OVER]] });

    const plan = await w.engine.planRemoteMirror();
    expect(plan.ok).toBe(true);
    const result = await w.engine.applyRemoteMirror(plan);

    expect(result.errors).toEqual([]);
    expect(w.vault.get('big.bin')?.body).toBe(OVER);
    expect(requestsOf(w, 'RANGE', 'big.bin').map(r => r.range)).toEqual(OVER_RANGES);
    expect(requestsOf(w, 'GET')).toEqual([]);
    expect(w.stagingLeft()).toEqual([]);
  });

  it('[SPEC:RQC-21] a file deleted locally but edited on the server is restored in ranges, and is not deleted on the server', async () => {
    const w = await buildRangedWorld({
      remote: [['big.bin', OVER]], state: [{ path: 'big.bin', body: 'the content both sides had' }],
    });

    await w.manual();

    expect(w.logs.some(l => l.includes('conflict(local-delete vs remote-edit): restoring remote') && l.includes('big.bin'))).toBe(true);
    expect(w.vault.get('big.bin')?.body).toBe(OVER);
    expect(requestsOf(w, 'RANGE', 'big.bin').map(r => r.range)).toEqual(OVER_RANGES);
    expect(requestsOf(w, 'GET')).toEqual([]);
    expect(w.client.deleteFile).not.toHaveBeenCalled();
    expect(w.remote.get('big.bin')?.body).toBe(OVER);
    expect(w.stagingLeft()).toEqual([]);
  });
});

describe('[SPEC:RQC-23] the byte budget counts a file over the ceiling as one block only in the new-file download batch', () => {
  it('[SPEC:RQC-23] two new files over the ceiling are each admitted with the size of one block', async () => {
    const acquire = doubles.spyOn(ByteSemaphore.prototype, 'acquire');
    try {
      const w = await buildRangedWorld({ remote: [['down/a.bin', OVER], ['down/b.bin', OVER]] });

      await w.manual();

      // The probe file is identical on both sides, so only the two new files go through the download batch.
      expect(acquire.mock.calls.map(([bytes]) => bytes)).toEqual([BLOCK, BLOCK]);
      expect(w.vault.get('down/a.bin')?.body).toBe(OVER);
      expect(w.vault.get('down/b.bin')?.body).toBe(OVER);
      expect(w.stagingLeft()).toEqual([]);
    } finally {
      acquire.mockRestore();
    }
  });

  it('[SPEC:RQC-23] the other batches count the file size', async () => {
    const acquire = doubles.spyOn(ByteSemaphore.prototype, 'acquire');
    try {
      // A tracked file makes this the incremental sync, whose listing batch counts every file at its size.
      const w = await buildRangedWorld({ remote: [['big.bin', OVER]], state: [{ path: PROBE_PATH, body: PROBE_BODY }] });

      await w.manual();

      const budgets = acquire.mock.calls.map(([bytes]) => bytes);
      expect(budgets).toContain(3000);
      expect(budgets).not.toContain(BLOCK);
      expect(w.vault.get('big.bin')?.body).toBe(OVER);
    } finally {
      acquire.mockRestore();
    }
  });
});

// The fake server is part of every test above, so its own answers are pinned here: the later tests that break it on purpose
// (faults, server modes) rely on these.
describe('the range-capable fake server', () => {
  async function etagOf(w: RangedWorld, path: string): Promise<string> {
    return (await w.client.statFile(path))!.etag!;
  }

  it('answers a block with 206, the bytes and Content-Range, clamps the last block, and answers 416 past the end', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });
    const etag = await etagOf(w, 'big.bin');

    const mid = await w.client.getRange('big.bin', 1048, 2095, etag);
    const last = await w.client.getRange('big.bin', 2096, 3095, etag);
    const past = await w.client.getRange('big.bin', 3000, 3999, etag);

    expect([mid.status, mid.contentRange, mid.contentEncoding, mid.body.byteLength]).toEqual([206, 'bytes 1048-2095/3000', null, 1048]);
    expect([last.status, last.contentRange, last.body.byteLength]).toEqual([206, 'bytes 2096-2999/3000', 904]);
    expect([past.status, past.contentRange, past.body.byteLength]).toEqual([416, null, 0]);
    expect(w.requests.map(r => [r.kind, r.range, r.ifMatch, r.bytes])).toEqual([
      ['RANGE', 'bytes=1048-2095', '"big.bin-v1"', 1048],
      ['RANGE', 'bytes=2096-3095', '"big.bin-v1"', 904],
      ['RANGE', 'bytes=3000-3999', '"big.bin-v1"', 0],
    ]);
  });

  it('refuses a request the contract forbids, a one-byte range from 0 or an end before the start', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });
    const etag = await etagOf(w, 'big.bin');

    await expect(w.client.getRange('big.bin', 0, 0, etag)).rejects.toThrow('invalid range request: bytes=0-0');
    await expect(w.client.getRange('big.bin', 10, 5, etag)).rejects.toThrow('invalid range request');
  });

  it('answers 412 for an ETag that is no longer current, 404 for a missing file, and a weak ETag is compared without W/', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });
    const etag = await etagOf(w, 'big.bin');
    expect(etag).toBe('"big.bin-v1"');

    w.remote.set('big.bin', { body: 'x'.repeat(3000), mtime: REMOTE_MTIME });

    expect((await w.client.getRange('big.bin', 0, 1047, etag)).status).toBe(412);
    expect(await etagOf(w, 'big.bin')).toBe('"big.bin-v2"');
    expect((await w.client.getRange('big.bin', 0, 1047, 'W/"big.bin-v2"')).status).toBe(206);
    expect((await w.client.getRange('gone.bin', 0, 1047, etag)).status).toBe(404);
  });

  it('serves the weak ETag form when asked', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]], weakEtag: true });

    expect(await etagOf(w, 'big.bin')).toBe('W/"big.bin-v1"');
  });

  it('breaks its answers as the server mode says, and setServerMode switches the later answers', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });
    const etag = await etagOf(w, 'big.bin');
    const ask = async () => {
      const res = await w.client.getRange('big.bin', 1048, 2095, etag);
      return [res.status, res.contentRange, res.contentEncoding, res.body.byteLength];
    };

    expect(await ask()).toEqual([206, 'bytes 1048-2095/3000', null, 1048]);
    w.setServerMode('ignore-range');
    expect(await ask()).toEqual([200, null, null, 0]);
    w.setServerMode('content-encoding');
    expect(await ask()).toEqual([206, 'bytes 1048-2095/3000', 'gzip', 1048]);
    w.setServerMode('bad-content-range');
    expect(await ask()).toEqual([206, 'bytes 1049-2096/3000', null, 1048]);
    w.setServerMode('stale-412');
    expect(await ask()).toEqual([412, null, null, 0]);
    w.setServerMode('ranges');
    expect(await ask()).toEqual([206, 'bytes 1048-2095/3000', null, 1048]);
  });

  it('fires each fault once at its block, never on the probe request, and the remote change makes the old ETag stale', async () => {
    const changed = 'c'.repeat(3000);
    const input: RangedWorldInput = {
      remote: [['big.bin', OVER]],
      faults: [
        { atBlock: 0, kind: 'status', status: 500 },
        { atBlock: 1, kind: 'short' },
        { atBlock: 2, kind: 'total-mismatch' },
      ],
    };
    const w = await buildRangedWorld(input);
    const etag = await etagOf(w, 'big.bin');
    const answer = async (start: number, end: number) => {
      const res = await w.client.getRange('big.bin', start, end, etag);
      return [res.status, res.contentRange, res.body.byteLength];
    };

    // The probe asks bytes 0-1: it is not block 0, so the status fault is still waiting.
    expect(await answer(0, 1)).toEqual([206, 'bytes 0-1/3000', 2]);
    expect(await answer(0, 1047)).toEqual([500, null, 0]);
    expect(await answer(0, 1047)).toEqual([206, 'bytes 0-1047/3000', 1048]);
    expect(await answer(1048, 2095)).toEqual([206, 'bytes 1048-2095/3000', 1047]);
    expect(await answer(1048, 2095)).toEqual([206, 'bytes 1048-2095/3000', 1048]);
    expect(await answer(2096, 3095)).toEqual([206, 'bytes 2096-2999/3001', 904]);
    expect(await answer(2096, 3095)).toEqual([206, 'bytes 2096-2999/3000', 904]);

    const changing = await buildRangedWorld({ remote: [['big.bin', OVER]], faults: [{ atBlock: 1, kind: 'change-remote', body: changed }] });
    const changingEtag = await etagOf(changing, 'big.bin');
    expect((await changing.client.getRange('big.bin', 0, 1047, changingEtag)).status).toBe(206);
    expect((await changing.client.getRange('big.bin', 1048, 2095, changingEtag)).status).toBe(412);
    expect(changing.remote.get('big.bin')?.body).toBe(changed);
    expect(await etagOf(changing, 'big.bin')).toBe('"big.bin-v2"');
  });

  it('records uploads and downloads, and keeps the probe file on both sides by default', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });

    await w.client.downloadFile('big.bin');
    await w.client.uploadFile('up.bin', enc.encode('abc').buffer as ArrayBuffer, 5, { ifMatchEtag: 'e1' });
    await w.client.uploadChunked('chunked.bin', enc.encode('a'.repeat(2500)).buffer as ArrayBuffer, BLOCK);

    expect(w.requests).toEqual([
      { kind: 'GET', path: 'big.bin', bytes: 3000 },
      { kind: 'PUT', path: 'up.bin', bytes: 3, ifMatch: '"e1"' },
      { kind: 'CHUNK', path: 'chunked.bin', bytes: 1048 },
      { kind: 'CHUNK', path: 'chunked.bin', bytes: 1048 },
      { kind: 'CHUNK', path: 'chunked.bin', bytes: 404 },
    ]);
    expect(w.vault.get(PROBE_PATH)?.body).toBe(PROBE_BODY);
    expect(w.remote.get(PROBE_PATH)?.body).toBe(PROBE_BODY);
  });
});
