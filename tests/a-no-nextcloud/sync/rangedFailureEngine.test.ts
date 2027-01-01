// Engine-level tests for a ranged download that breaks half way (docs/spec.md §9.4b). A block that does not add up (a short
// block, a checksum that differs) or a server error is the file's error: nothing is written, the temporary file is gone, the
// error is recorded and the file is retried, and the verdict about the server stays "supported". A change of the remote file
// during the transfer (412 with a new ETag, 404, 416, a Content-Range total that differs) is not an error: the file is queued
// for retry quietly. Either way the next sync converges, and a temporary file left by an earlier interruption is never uploaded.
// Runs the real SyncEngine over the shared in-memory vault and range-capable fake server; every fault fires once, so the sync
// after a failure is clean.
import { describe, it, expect, beforeEach } from '../../testkit';
import { tmpPathFor } from '../../../src/data/LocalAdapter';
import type { RangeSupportProbe } from '../../../src/sync/transfer/RangeSupport';
import { sha256 } from '../../../src/util/hash';
import { CEILING_MB, OVER, buildRangedWorld } from '../support/rangedWorld';
import type { RangeFault, RangedWorld, RangedWorldInput, RecordedRequest } from '../support/rangedWorld';

const enc = new TextEncoder();
const hashOf = (s: string): Promise<string> => sha256(enc.encode(s).buffer as ArrayBuffer);

// floor(0.001 x 1048576) = 1048 bytes: the ceiling and the block size. OVER (3000 bytes) is three blocks of 1048, 1048 and 904.
const OVER_BLOCKS = 3;
const OVER_BYTES = 3000;
// The file sits in a folder so that its temporary file (a hidden name in the same folder) is visible to the vault listing.
const PATH = 'notes/big.bin';
const LOCAL_BASE = 'base';
// What the server holds after a "change-remote" fault: three blocks again (1048, 1048 and 404 bytes).
const CHANGED = 'c'.repeat(2500);
const CHANGED_BLOCKS = 3;
// What the server holds after a change that brings the file under the ceiling: one plain GET.
const SHRUNK = 'tiny now';
const WRONG_CHECKSUM = 'f'.repeat(64);
// A local-only file next to the temporary file, which a sync does upload.
const CONTROL_PATH = 'notes/stray.md';

beforeEach(() => {
  (globalThis as { navigator?: unknown }).navigator ??= {};
});

function requestsOf(w: RangedWorld, kind: RecordedRequest['kind'], path?: string): RecordedRequest[] {
  return w.requests.filter(r => r.kind === kind && (path === undefined || r.path === path));
}

const logLines = (w: RangedWorld, prefix: string): string[] => w.logs.filter(l => l.startsWith(prefix));
const retryFilesOf = (w: RangedWorld): string[] => w.engine.getStatusReport().retryFiles;
const uploadsOf = (w: RangedWorld): RecordedRequest[] => w.requests.filter(r => r.kind === 'PUT' || r.kind === 'CHUNK');

/** A deep copy that compares by value later; `undefined` (no such file or no such state) becomes `null`. */
const snapshot = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));

// The two shapes of a download over the ceiling: a file the vault does not have, and a tracked file whose remote body changed.
type Shape = 'a new file' | 'an update of a tracked file';
const SHAPES: Shape[] = ['a new file', 'an update of a tracked file'];

function shapeInput(shape: Shape): RangedWorldInput {
  return shape === 'a new file'
    ? { remote: [[PATH, OVER]] }
    : { vault: [[PATH, LOCAL_BASE]], remote: [[PATH, OVER]], state: [{ path: PATH, body: LOCAL_BASE }] };
}

function buildFor(shape: Shape, extra: Partial<RangedWorldInput> = {}): Promise<RangedWorld> {
  return buildRangedWorld({ ...shapeInput(shape), ...extra });
}

interface Before { local: unknown; state: unknown }

/** What the file looks like on this side before the sync that breaks. */
function capture(w: RangedWorld): Before {
  return { local: snapshot(w.vault.get(PATH)), state: snapshot(w.stateDB.getFile(PATH)) };
}

/** The server reports a SHA-256 for `path` that its body does not have. Returns a function that tells the truth again. */
function reportWrongChecksum(w: RangedWorld, path: string): () => void {
  const realFiles = w.client.getFiles.getMockImplementation();
  const realStat = w.client.statFile.getMockImplementation();
  if (!realFiles || !realStat) throw new Error('the fake client has no listing');
  w.client.getFiles.mockImplementation(async () => (await realFiles()).map(f => (f.path === path ? { ...f, checksum: WRONG_CHECKSUM } : f)));
  w.client.statFile.mockImplementation(async (p: string) => {
    const info = await realStat(p);
    return info !== null && info.path === path ? { ...info, checksum: WRONG_CHECKSUM } : info;
  });
  return () => {
    w.client.getFiles.mockImplementation(realFiles);
    w.client.statFile.mockImplementation(realStat);
  };
}

/** The file was not touched: local, state and server are as before, and no temporary file, whole-body GET or upload exists. */
function expectNothingApplied(w: RangedWorld, before: Before): void {
  expect(snapshot(w.vault.get(PATH))).toEqual(before.local);
  expect(snapshot(w.stateDB.getFile(PATH))).toEqual(before.state);
  expect(w.stagingLeft()).toEqual([]);
  expect(w.localAdapter.atomicWriteBinary).not.toHaveBeenCalled();
  expect(requestsOf(w, 'GET', PATH)).toEqual([]);
  expect(uploadsOf(w)).toEqual([]);
  expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 0, uploadedCount: 0, conflictedCount: 0 });
}

/**
 * The failure did not teach the engine that the server cannot send ranges: nothing is counted as a ceiling skip, and the
 * verdict the sync remembered is still "supported" (asked again it is answered from memory, with no new probe request).
 */
async function expectVerdictStillSupported(w: RangedWorld): Promise<void> {
  expect(w.engine.getLastSessionSummary()?.ceilingSkippedPaths.size).toBe(0);
  expect(logLines(w, 'range: unsupported(')).toEqual([]);
  expect(logLines(w, 'request-limit: skipped ')).toEqual([]);
  const probe = (w.engine as unknown as { rangeProbe: RangeSupportProbe }).rangeProbe;
  const requestsBefore = w.requests.length;
  await expect(probe.verdict(w.client as never, CEILING_MB)).resolves.toEqual({ kind: 'supported' });
  expect(w.requests).toHaveLength(requestsBefore);
}

/** The file is the file's own error: one error with this text, the file queued for retry. */
function expectRecordedAsError(w: RangedWorld, message: string): void {
  const summary = w.engine.getLastSessionSummary();
  expect(summary?.errorCount).toBe(1);
  expect(summary?.errors).toHaveLength(1);
  expect(summary?.errors[0]).toMatchObject({ path: PATH, message: expect.stringContaining(message) });
  expect(retryFilesOf(w)).toEqual([PATH]);
}

const CHANGED_LOG = `range: remote changed during the transfer → retry next sync ${PATH}`;

/** A change on the server is not an error: nothing is recorded as one, the file is queued, one line says why. */
function expectQueuedQuietly(w: RangedWorld): void {
  const summary = w.engine.getLastSessionSummary();
  expect(summary?.errorCount).toBe(0);
  expect(summary?.errors).toEqual([]);
  expect(retryFilesOf(w)).toEqual([PATH]);
  expect(logLines(w, 'range: remote changed during the transfer')).toEqual([CHANGED_LOG]);
  expect(logLines(w, 'range: abort(')).toEqual([`range: abort(remote-changed) ${PATH}`]);
}

/**
 * The next sync fetches `body` in blocks, writes it, records the state and clears the retry queue; the sync after that finds
 * nothing to do (no request, no write, no upload) and leaves the server's copy as it was.
 */
async function expectConvergesByRanges(w: RangedWorld, body: string, blocks: number): Promise<void> {
  const rangeRequestsBefore = requestsOf(w, 'RANGE', PATH).length;
  await w.manual();

  expect(requestsOf(w, 'RANGE', PATH)).toHaveLength(rangeRequestsBefore + blocks);
  expect(requestsOf(w, 'GET', PATH)).toEqual([]);
  expect(w.vault.get(PATH)?.body).toBe(body);
  expect(w.stateDB.getFile(PATH)).toMatchObject({
    localHash: await hashOf(body), size: enc.encode(body).length, isConflicted: false,
  });
  expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 1, errorCount: 0, uploadedCount: 0 });
  expect(retryFilesOf(w)).toEqual([]);
  expect(w.stagingLeft()).toEqual([]);

  const requestsAfter = w.requests.length;
  await w.manual();

  expect(w.requests).toHaveLength(requestsAfter);
  expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 0, uploadedCount: 0, errorCount: 0 });
  expect(uploadsOf(w)).toEqual([]);
  expect(w.vault.get(PATH)?.body).toBe(body);
  expect(w.remote.get(PATH)?.body).toBe(body);
  expect(w.stagingLeft()).toEqual([]);
}

const BLOCK_NUMBERS = [0, 1, OVER_BLOCKS - 1];

describe.each(SHAPES)('[SPEC:RQC-8] a body that does not add up writes nothing and is retried (%s)', (shape) => {
  it.each(BLOCK_NUMBERS)('[SPEC:RQC-8] a short block at index %i (0-based) fails the length check, and the next sync converges', async (atBlock) => {
    const fault: RangeFault = { atBlock, kind: 'short' };
    const w = await buildFor(shape, { faults: [fault] });
    const before = capture(w);

    await w.manual();

    // The short block is the one that fails; the blocks before it were fetched, the ones after it never are.
    expect(requestsOf(w, 'RANGE', PATH)).toHaveLength(atBlock + 1);
    expectNothingApplied(w, before);
    expectRecordedAsError(w, 'length check');
    expect(logLines(w, 'range: abort(')).toEqual([`range: abort(length) ${PATH}`]);
    await expectVerdictStillSupported(w);

    await expectConvergesByRanges(w, OVER, OVER_BLOCKS);
  });

  it('[SPEC:RQC-8] a checksum that differs from the body fails the checksum check after the last block, and the next sync converges', async () => {
    const w = await buildFor(shape);
    const tellTheTruth = reportWrongChecksum(w, PATH);
    const before = capture(w);

    await w.manual();

    // Every block arrived and had the right length; only the hash of the whole body disagrees with the server.
    expect(requestsOf(w, 'RANGE', PATH)).toHaveLength(OVER_BLOCKS);
    expectNothingApplied(w, before);
    expectRecordedAsError(w, 'checksum check');
    expect(logLines(w, 'range: abort(')).toEqual([`range: abort(checksum) ${PATH}`]);
    expect(logLines(w, 'range: done')).toEqual([]);
    await expectVerdictStillSupported(w);

    tellTheTruth();
    await expectConvergesByRanges(w, OVER, OVER_BLOCKS);
  });

  it.each(BLOCK_NUMBERS)('[SPEC:RQC-8] a 500 at block index %i (0-based) is a NetworkError: recorded and retried like any failed download', async (atBlock) => {
    const fault: RangeFault = { atBlock, kind: 'status', status: 500 };
    const w = await buildFor(shape, { faults: [fault] });
    const before = capture(w);

    await w.manual();

    expect(requestsOf(w, 'RANGE', PATH)).toHaveLength(atBlock + 1);
    expectNothingApplied(w, before);
    expectRecordedAsError(w, 'HTTP 500');
    expect(logLines(w, 'range: abort(')).toEqual([`range: abort(http-500) ${PATH}`]);
    await expectVerdictStillSupported(w);

    await expectConvergesByRanges(w, OVER, OVER_BLOCKS);
  });
});

describe('[SPEC:RQC-8] a failed file does not stop the session', () => {
  it('[SPEC:RQC-8] a file under the ceiling still arrives in the same sync as a short block of a file over it', async () => {
    const w = await buildRangedWorld({ remote: [[PATH, OVER], ['ok.md', 'fine']], faults: [{ atBlock: 1, kind: 'short' }] });

    await w.manual();

    expect(w.vault.get('ok.md')?.body).toBe('fine');
    expect(w.vault.has(PATH)).toBe(false);
    expect(w.stagingLeft()).toEqual([]);
    expect(w.engine.getLastSessionSummary()).toMatchObject({ errorCount: 1, downloadedCount: 1 });
    expect(retryFilesOf(w)).toEqual([PATH]);

    await expectConvergesByRanges(w, OVER, OVER_BLOCKS);
    expect(w.vault.get('ok.md')?.body).toBe('fine');
  });
});

describe.each(SHAPES)('[SPEC:RQC-9] a change of the remote file stops the transfer quietly and the next sync converges (%s)', (shape) => {
  it.each(BLOCK_NUMBERS)('[SPEC:RQC-9] the file changes on the server before block index %i (0-based): 412 with a new ETag', async (atBlock) => {
    const fault: RangeFault = { atBlock, kind: 'change-remote', body: CHANGED };
    const w = await buildFor(shape, { faults: [fault] });
    const before = capture(w);

    await w.manual();

    // The request that meets the new ETag is the last one: the earlier blocks were fetched, the later ones never are.
    expect(requestsOf(w, 'RANGE', PATH)).toHaveLength(atBlock + 1);
    expect(requestsOf(w, 'RANGE', PATH).map(r => r.ifMatch)).toEqual(Array(atBlock + 1).fill('"notes/big.bin-v1"'));
    expect(w.remote.get(PATH)?.body).toBe(CHANGED);
    expectNothingApplied(w, before);
    expectQueuedQuietly(w);
    await expectVerdictStillSupported(w);

    // The next sync starts from the listing again: the new ETag and the new body, in blocks.
    await expectConvergesByRanges(w, CHANGED, CHANGED_BLOCKS);
    expect(requestsOf(w, 'RANGE', PATH).slice(-CHANGED_BLOCKS).map(r => r.ifMatch)).toEqual(Array(CHANGED_BLOCKS).fill('"notes/big.bin-v2"'));
  });

  it('[SPEC:RQC-9] the file changes on the server to a size under the ceiling: the next sync fetches it with one plain GET', async () => {
    const w = await buildFor(shape, { faults: [{ atBlock: 1, kind: 'change-remote', body: SHRUNK }] });
    const before = capture(w);

    await w.manual();

    expectNothingApplied(w, before);
    expectQueuedQuietly(w);
    await expectVerdictStillSupported(w);
    const rangeRequestsBefore = requestsOf(w, 'RANGE', PATH).length;

    await w.manual();

    expect(requestsOf(w, 'RANGE', PATH)).toHaveLength(rangeRequestsBefore);
    expect(requestsOf(w, 'GET', PATH)).toHaveLength(1);
    expect(w.vault.get(PATH)?.body).toBe(SHRUNK);
    expect(w.stateDB.getFile(PATH)).toMatchObject({ localHash: await hashOf(SHRUNK), size: SHRUNK.length, isConflicted: false });
    expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 1, errorCount: 0 });
    expect(retryFilesOf(w)).toEqual([]);
    expect(w.stagingLeft()).toEqual([]);
  });

  it.each([404, 416])('[SPEC:RQC-9] a %i at the second block means the file is gone or smaller: quiet retry, and the next sync converges', async (status) => {
    const w = await buildFor(shape, { faults: [{ atBlock: 1, kind: 'status', status }] });
    const before = capture(w);

    await w.manual();

    expect(requestsOf(w, 'RANGE', PATH)).toHaveLength(2);
    expectNothingApplied(w, before);
    expectQueuedQuietly(w);
    await expectVerdictStillSupported(w);

    await expectConvergesByRanges(w, OVER, OVER_BLOCKS);
  });

  it('[SPEC:RQC-9] a Content-Range total that differs from the declared size means the file changed: quiet retry, and the next sync converges', async () => {
    const w = await buildFor(shape, { faults: [{ atBlock: 1, kind: 'total-mismatch' }] });
    const before = capture(w);

    await w.manual();

    expect(requestsOf(w, 'RANGE', PATH)).toHaveLength(2);
    expectNothingApplied(w, before);
    expectQueuedQuietly(w);
    await expectVerdictStillSupported(w);

    await expectConvergesByRanges(w, OVER, OVER_BLOCKS);
  });
});

describe('[SPEC:RQC-8][SPEC:RQC-9] one failure of each kind in a row', () => {
  it('[SPEC:RQC-8][SPEC:RQC-9] a short block, then a remote change, then a clean sync: each leaves the file as it was, the last one converges', async () => {
    const w = await buildFor('an update of a tracked file', {
      faults: [{ atBlock: 1, kind: 'short' }, { atBlock: 2, kind: 'status', status: 416 }],
    });
    const before = capture(w);

    await w.manual();
    expectNothingApplied(w, before);
    expectRecordedAsError(w, 'length check');

    // The second fault is still pending: block 2 is where the next sync breaks, this time as a change of the remote file.
    await w.manual();
    expectNothingApplied(w, before);
    expect(w.engine.getLastSessionSummary()?.errorCount).toBe(0);
    expect(retryFilesOf(w)).toEqual([PATH]);
    expect(logLines(w, 'range: remote changed during the transfer')).toEqual([CHANGED_LOG]);

    await expectConvergesByRanges(w, OVER, OVER_BLOCKS);
  });
});

describe.each(SHAPES)('[SPEC:RQC-6] a temporary file left by an interrupted transfer is never synced (%s)', (shape) => {
  // A leftover of the first kind is itself over the ceiling (a half-written copy), so a mistaken upload would be a chunked one.
  const LEFTOVERS: Array<[string, string]> = [['over the ceiling', 'x'.repeat(2000)], ['under the ceiling', 'half']];

  it.each(LEFTOVERS)('[SPEC:RQC-6] a leftover %s is not uploaded, tracked or listed on the server, and the file arrives in blocks', async (_name, leftover) => {
    const tmp = tmpPathFor(PATH);
    expect(tmp).not.toBe(PATH);
    expect(tmp.startsWith('notes/')).toBe(true);
    const base = shapeInput(shape);
    // The control: an ordinary local-only file in the same folder is uploaded, so the leftover stays home because of what it is.
    const w = await buildRangedWorld({ ...base, vault: [...(base.vault ?? []), [tmp, leftover], [CONTROL_PATH, 'stray']] });
    expect(w.localAdapter.listVaultFiles().map(f => f.path)).toContain(tmp);

    await w.manual();

    expect(uploadsOf(w).map(r => `${r.kind} ${r.path}`)).toEqual([`PUT ${CONTROL_PATH}`]);
    expect(requestsOf(w, 'GET')).toEqual([]);
    expect([...w.remote.keys()]).not.toContain(tmp);
    expect(w.stateDB.getFile(tmp)).toBeUndefined();
    expect(w.vault.get(PATH)?.body).toBe(OVER);
    expect(requestsOf(w, 'RANGE', PATH)).toHaveLength(OVER_BLOCKS);
    expect(w.localAdapter.beginStaging).toHaveBeenCalledTimes(1);
    expect(w.localAdapter.beginStaging.mock.calls[0][0]).toBe(PATH);
    expect(w.stagingLeft()).toEqual([]);
    // One download (the file) and one upload (the control), nothing else.
    expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 1, uploadedCount: 1, errorCount: 0 });

    // The leftover stays out of every later sync as well.
    await w.manual();

    expect(uploadsOf(w)).toHaveLength(1);
    expect([...w.remote.keys()]).not.toContain(tmp);
    expect(w.stateDB.getFile(tmp)).toBeUndefined();
    expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 0, uploadedCount: 0, errorCount: 0 });
  });

  it('[SPEC:RQC-6] a leftover next to a file whose transfer fails is still not uploaded, and the retry succeeds', async () => {
    const tmp = tmpPathFor(PATH);
    const base = shapeInput(shape);
    const w = await buildRangedWorld({
      ...base, vault: [...(base.vault ?? []), [tmp, 'x'.repeat(2000)]], faults: [{ atBlock: 1, kind: 'short' }],
    });

    await w.manual();

    expect(uploadsOf(w)).toEqual([]);
    expect(w.stagingLeft()).toEqual([]);
    expect(retryFilesOf(w)).toEqual([PATH]);

    await w.manual();

    expect(uploadsOf(w)).toEqual([]);
    expect([...w.remote.keys()]).not.toContain(tmp);
    expect(w.vault.get(PATH)?.body).toBe(OVER);
    expect(w.stateDB.getFile(PATH)).toMatchObject({ localHash: await hashOf(OVER), size: OVER_BYTES, isConflicted: false });
    expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 1, errorCount: 0 });
    expect(retryFilesOf(w)).toEqual([]);
  });
});
