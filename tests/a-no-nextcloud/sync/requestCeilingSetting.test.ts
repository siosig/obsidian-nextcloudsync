// Engine-level tests for changing `maxRequestSizeMB` while the engine lives (docs/spec.md §9.4b): the ceiling is read at every
// decision and never cached, so a value changed between two syncs of the same engine applies to the next download, and a
// file over `maxFileSizeMB` is a §9.4 skip that never reaches the ceiling. Runs the real SyncEngine over the shared in-memory
// vault and range-capable fake server; the settings object is the one the engine holds, so changing it is what the settings
// screen does.
import { describe, it, expect, beforeEach } from '../../testkit';
import {
  CEILING_MB, OVER, PROBE_PATH, buildRangedWorld,
} from '../support/rangedWorld';
import type { RangedWorld, RecordedRequest } from '../support/rangedWorld';

// floor(0.001 x 1048576): the block size at the ceiling of these tests. OVER (3000 bytes) is 1048 + 1048 + 904.
const OVER_RANGES = ['bytes=0-1047', 'bytes=1048-2095', 'bytes=2096-2999'];
// The same 3000 bytes with another content, so that the checksum of the listing differs from OVER.
const OTHER = 'q'.repeat(3000);
const THIRD = 'z'.repeat(3000);
const REMOTE_MTIME = 7_000;
// floor(0.002 x 1048576) = 2097: a block, and the §9.4 size limit (2097 bytes is not over it, 2098 is).
const CEILING_2_MB = 0.002;
const BLOCK_2 = 2097;
// 1500 bytes: over the ceiling of 0.001 MB (1048) and under the size limit of 0.002 MB (2097).
const MID = 'm'.repeat(1500);

beforeEach(() => {
  (globalThis as { navigator?: unknown }).navigator ??= {};
});

function requestsOf(requests: RecordedRequest[], kind: RecordedRequest['kind'], path?: string): RecordedRequest[] {
  return requests.filter(r => r.kind === kind && (path === undefined || r.path === path));
}

/** One sync of the world, and only the requests that sync sent. */
async function syncOnce(w: RangedWorld): Promise<RecordedRequest[]> {
  const from = w.requests.length;
  await w.manual();
  return w.requests.slice(from);
}

/** Changes the file on the server the way another device would: a new body (and a newer mtime). */
function changeRemote(w: RangedWorld, path: string, body: string): void {
  w.remote.set(path, { body, mtime: REMOTE_MTIME });
}

describe('[SPEC:RQC-3] the request ceiling is read at every decision', () => {
  it('[SPEC:RQC-3] a ceiling lowered to 0 between syncs turns the next update of a tracked file from ranges into one GET', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });
    const first = await syncOnce(w);
    expect(requestsOf(first, 'RANGE', 'big.bin').map(r => r.range)).toEqual(OVER_RANGES);
    expect(requestsOf(first, 'GET')).toEqual([]);
    expect(w.vault.get('big.bin')?.body).toBe(OVER);

    changeRemote(w, 'big.bin', OTHER);
    w.settings.maxRequestSizeMB = 0;
    const second = await syncOnce(w);

    expect(w.vault.get('big.bin')?.body).toBe(OTHER);
    expect(requestsOf(second, 'GET', 'big.bin')).toHaveLength(1);
    // No Range request at all: neither a block of the file nor the support probe.
    expect(requestsOf(second, 'RANGE')).toEqual([]);
    expect(w.stagingLeft()).toEqual([]);
    expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 1, errorCount: 0 });
  });

  it('[SPEC:RQC-3] a ceiling raised from 0 between syncs turns the next update of a tracked file from one GET into ranges', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]], settings: { maxRequestSizeMB: 0 } });
    const first = await syncOnce(w);
    expect(requestsOf(first, 'GET', 'big.bin')).toHaveLength(1);
    expect(requestsOf(first, 'RANGE')).toEqual([]);
    expect(w.vault.get('big.bin')?.body).toBe(OVER);

    changeRemote(w, 'big.bin', OTHER);
    w.settings.maxRequestSizeMB = CEILING_MB;
    const second = await syncOnce(w);

    expect(w.vault.get('big.bin')?.body).toBe(OTHER);
    expect(requestsOf(second, 'RANGE', 'big.bin').map(r => r.range)).toEqual(OVER_RANGES);
    expect(requestsOf(second, 'RANGE', PROBE_PATH).map(r => r.range)).toEqual(['bytes=0-1']);
    expect(requestsOf(second, 'GET')).toEqual([]);
    expect(w.stagingLeft()).toEqual([]);
    expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 1, errorCount: 0 });
  });

  it('[SPEC:RQC-3] a new file is fetched under the ceiling in force when it is decided: ranges, then one GET after 0', async () => {
    const w = await buildRangedWorld({ remote: [['first.bin', OVER]] });
    const first = await syncOnce(w);
    expect(requestsOf(first, 'RANGE', 'first.bin')).toHaveLength(3);

    // Another file of the same size arrives after the ceiling was set to 0.
    w.settings.maxRequestSizeMB = 0;
    changeRemote(w, 'second.bin', OTHER);
    const second = await syncOnce(w);

    expect(w.vault.get('first.bin')?.body).toBe(OVER);
    expect(w.vault.get('second.bin')?.body).toBe(OTHER);
    expect(requestsOf(second, 'GET').map(r => r.path)).toEqual(['second.bin']);
    expect(requestsOf(second, 'RANGE')).toEqual([]);
    expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 1, errorCount: 0 });
  });

  it('[SPEC:RQC-3] a ceiling that goes 0.001, 0, 0.001 on one engine switches the transfer each time and every sync converges', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });

    const ranged1 = await syncOnce(w);
    expect(requestsOf(ranged1, 'RANGE', 'big.bin')).toHaveLength(3);
    expect(requestsOf(ranged1, 'GET')).toEqual([]);

    w.settings.maxRequestSizeMB = 0;
    changeRemote(w, 'big.bin', OTHER);
    const single = await syncOnce(w);
    expect(requestsOf(single, 'GET', 'big.bin')).toHaveLength(1);
    expect(requestsOf(single, 'RANGE')).toEqual([]);
    expect(w.vault.get('big.bin')?.body).toBe(OTHER);

    w.settings.maxRequestSizeMB = CEILING_MB;
    changeRemote(w, 'big.bin', THIRD);
    const ranged2 = await syncOnce(w);
    expect(requestsOf(ranged2, 'RANGE', 'big.bin').map(r => r.range)).toEqual(OVER_RANGES);
    expect(requestsOf(ranged2, 'GET')).toEqual([]);

    expect(w.vault.get('big.bin')?.body).toBe(THIRD);
    expect(w.remote.get('big.bin')?.body).toBe(THIRD);
    expect(w.stagingLeft()).toEqual([]);
    // Nothing is left to do: the next sync sends no transfer request at all.
    const idle = await syncOnce(w);
    expect(requestsOf(idle, 'GET')).toEqual([]);
    expect(requestsOf(idle, 'RANGE', 'big.bin')).toEqual([]);
    expect(requestsOf(idle, 'PUT')).toEqual([]);
  });

  it('[SPEC:RQC-3] the block size follows the ceiling as changed: 1048-byte blocks, then 2097-byte blocks', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });
    const first = await syncOnce(w);
    expect(requestsOf(first, 'RANGE', 'big.bin').map(r => r.range)).toEqual(OVER_RANGES);

    w.settings.maxRequestSizeMB = CEILING_2_MB;
    changeRemote(w, 'big.bin', OTHER);
    const second = await syncOnce(w);

    expect(requestsOf(second, 'RANGE', 'big.bin').map(r => r.range))
      .toEqual([`bytes=0-${BLOCK_2 - 1}`, `bytes=${BLOCK_2}-2999`]);
    expect(requestsOf(second, 'RANGE', 'big.bin').map(r => r.bytes)).toEqual([BLOCK_2, 3000 - BLOCK_2]);
    expect(requestsOf(second, 'GET')).toEqual([]);
    expect(w.vault.get('big.bin')?.body).toBe(OTHER);
  });

  it('[SPEC:RQC-3] a ceiling raised above the file size turns the same file from ranges into one GET', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });
    const first = await syncOnce(w);
    expect(requestsOf(first, 'RANGE', 'big.bin')).toHaveLength(3);

    // 0.01 MB = 10485 bytes: the 3000-byte file is now under the ceiling.
    w.settings.maxRequestSizeMB = 0.01;
    changeRemote(w, 'big.bin', OTHER);
    const second = await syncOnce(w);

    expect(requestsOf(second, 'GET', 'big.bin')).toHaveLength(1);
    expect(requestsOf(second, 'RANGE')).toEqual([]);
    expect(w.vault.get('big.bin')?.body).toBe(OTHER);
  });

  it('[SPEC:RQC-3] a ceiling changed while a sync is running applies to the downloads decided after it', async () => {
    // One transfer at a time, so that the order of the two downloads is the order of the listing.
    const w = await buildRangedWorld({
      remote: [['a.bin', OVER], ['b.bin', OTHER]], settings: { networkConcurrency: 1 },
    });
    const real = w.client.getRange.getMockImplementation();
    if (!real) throw new Error('getRange has no implementation');
    w.client.getRange.mockImplementation(async (path, start, endInclusive, etag) => {
      const res = await real(path, start, endInclusive, etag);
      // The last block of a.bin has been answered; the ceiling is changed before b.bin is decided.
      if (path === 'a.bin' && start === 2096) w.settings.maxRequestSizeMB = 0;
      return res;
    });

    await w.manual();

    expect(w.vault.get('a.bin')?.body).toBe(OVER);
    expect(w.vault.get('b.bin')?.body).toBe(OTHER);
    expect(requestsOf(w.requests, 'RANGE', 'a.bin').map(r => r.range)).toEqual(OVER_RANGES);
    expect(requestsOf(w.requests, 'RANGE', 'b.bin')).toEqual([]);
    expect(requestsOf(w.requests, 'GET').map(r => r.path)).toEqual(['b.bin']);
    expect(w.stagingLeft()).toEqual([]);
  });
});

describe('[SPEC:RQC-3] a file over maxFileSizeMB is a §9.4 skip that never reaches the ceiling', () => {
  it('[SPEC:RQC-3] sends no GET, no Range block and no support probe, and counts it as a size-limit skip', async () => {
    const w = await buildRangedWorld({ remote: [['huge.bin', OVER]], settings: { maxFileSizeMB: CEILING_2_MB } });

    const first = await syncOnce(w);

    expect(w.vault.has('huge.bin')).toBe(false);
    // Neither the file nor the probe file receives a Range request, and no body travels as a whole.
    expect(requestsOf(first, 'RANGE', 'huge.bin')).toEqual([]);
    expect(requestsOf(first, 'RANGE', PROBE_PATH)).toEqual([]);
    expect(requestsOf(first, 'GET', 'huge.bin')).toEqual([]);
    expect(w.localAdapter.beginStaging).not.toHaveBeenCalled();
    const summary = w.engine.getLastSessionSummary();
    expect([...summary!.oversizeSkippedPaths]).toEqual(['huge.bin']);
    expect([...summary!.ceilingSkippedPaths]).toEqual([]);
    expect(summary).toMatchObject({ downloadedCount: 0, errorCount: 0 });

    // A permanent skip: the next sync does not retry it and still sends nothing for it.
    const second = await syncOnce(w);
    expect(requestsOf(second, 'RANGE', 'huge.bin')).toEqual([]);
    expect(requestsOf(second, 'RANGE', PROBE_PATH)).toEqual([]);
    expect(requestsOf(second, 'GET', 'huge.bin')).toEqual([]);
    expect(w.vault.has('huge.bin')).toBe(false);
  });

  it('[SPEC:RQC-3] a file over the ceiling but not over maxFileSizeMB is still fetched in ranges beside the skipped one', async () => {
    const w = await buildRangedWorld({
      remote: [['huge.bin', OVER], ['mid.bin', MID]], settings: { maxFileSizeMB: CEILING_2_MB },
    });

    await w.manual();

    expect(w.vault.get('mid.bin')?.body).toBe(MID);
    expect(w.vault.has('huge.bin')).toBe(false);
    expect(requestsOf(w.requests, 'RANGE', 'mid.bin').map(r => r.range)).toEqual(['bytes=0-1047', 'bytes=1048-1499']);
    expect(requestsOf(w.requests, 'RANGE', 'huge.bin')).toEqual([]);
    expect(requestsOf(w.requests, 'GET')).toEqual([]);
    const summary = w.engine.getLastSessionSummary();
    expect([...summary!.oversizeSkippedPaths]).toEqual(['huge.bin']);
    expect([...summary!.ceilingSkippedPaths]).toEqual([]);
  });

  it('[SPEC:RQC-3] maxFileSizeMB raised after the skip is read at once: the next sync fetches the file, in ranges under the ceiling', async () => {
    const w = await buildRangedWorld({ remote: [['huge.bin', OVER]], settings: { maxFileSizeMB: CEILING_2_MB } });
    const skipped = await syncOnce(w);
    expect(requestsOf(skipped, 'RANGE')).toEqual([]);
    expect(w.vault.has('huge.bin')).toBe(false);

    w.settings.maxFileSizeMB = 0;
    const healed = await syncOnce(w);

    expect(w.vault.get('huge.bin')?.body).toBe(OVER);
    expect(requestsOf(healed, 'RANGE', 'huge.bin').map(r => r.range)).toEqual(OVER_RANGES);
    expect(requestsOf(healed, 'GET')).toEqual([]);
    expect([...w.engine.getLastSessionSummary()!.oversizeSkippedPaths]).toEqual([]);
    expect(w.stagingLeft()).toEqual([]);
  });
});
