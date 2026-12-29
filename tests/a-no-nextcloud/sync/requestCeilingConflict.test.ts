// Engine-level tests for a conflict where the remote file or the local file is over the request size ceiling (docs/spec.md §9.4b).
// The two sides are identical only by the server checksum (no body is fetched for a byte comparison); a markdown or merge-strategy
// file needs both whole bodies, so it stays conflicted with the local content kept; every other strategy decides as usual, where a
// remote win is a ranged write and a local win a ceiling upload (chunks, never one PUT). A conflict with both sides at or under the
// ceiling is exactly what it was. A conflict is made the way a real one arises: both sides changed since the last sync, so the
// baseline names an older body. Runs the real SyncEngine over the shared in-memory vault and range-capable fake server.
import { describe, it, expect, beforeEach, doubles } from '../../testkit';
import type { SyncSessionSummary } from '../../../src/types';
import { sha256 } from '../../../src/util/hash';
import { AT, CEILING_MB, OVER, buildRangedWorld } from '../support/rangedWorld';
import type { RangedWorld, RangedWorldInput, RecordedRequest } from '../support/rangedWorld';

const enc = new TextEncoder();
const hashOf = (s: string): Promise<string> => sha256(enc.encode(s).buffer as ArrayBuffer);

// floor(0.001 x 1048576): the ceiling, the block and the chunk size of these tests.
const BLOCK = 1048;
// The blocks of OVER (3000 bytes): 1048 + 1048 + 904.
const OVER_RANGES = ['bytes=0-1047', 'bytes=1048-2095', 'bytes=2096-2999'];
const LOCAL_MTIME = 1_000;
const REMOTE_MTIME = 7_000;
const NEWER_LOCAL_MTIME = 9_000;
const EDIT_MTIME = 50_000;
const EDIT = 'edited by the user';

/** What both sides held at the last sync. */
const BASE = 'base';
/** 2500 bytes and 3500 bytes: over the ceiling, one smaller and one bigger than OVER (3000 bytes). */
const LOCAL_OVER = 'L'.repeat(2500);
const LOCAL_BIGGER = 'M'.repeat(3500);
const SMALL_LOCAL = 'a small local edit';
const SMALL_REMOTE = 'a small remote edit';

const BIN = 'big.bin';
const MD = 'big.md';
// `txt` is one of the default Auto Merge File types, whose default strategy is merge.
const TXT = 'big.txt';

beforeEach(() => {
  (globalThis as { navigator?: unknown }).navigator ??= {};
});

function requestsOf(w: RangedWorld, kind: RecordedRequest['kind'], path?: string): RecordedRequest[] {
  return w.requests.filter(r => r.kind === kind && (path === undefined || r.path === path));
}

/** Every request about one path, whatever its kind. */
const trafficOf = (w: RangedWorld, path: string): RecordedRequest[] => w.requests.filter(r => r.path === path);

const logCount = (w: RangedWorld, line: string): number => w.logs.filter(l => l === line).length;
const skipLines = (w: RangedWorld): string[] => w.logs.filter(l => l.startsWith('request-limit: skipped '));

const keptLocalLine = (path: string): string =>
  `conflict: over the request size limit, merge needs the whole body → kept local as conflicted ${path}`;

function summaryOf(w: RangedWorld): SyncSessionSummary {
  const summary = w.engine.getLastSessionSummary();
  if (!summary) throw new Error('no sync has finished');
  return summary;
}

const retryQueueOf = (w: RangedWorld): string[] => (w.engine as unknown as { retryQueue: string[] }).retryQueue;
/** How many times the engine counted a conflict as decided (a deferred one is not counted). */
const conflictEncountersOf = (w: RangedWorld): number => (w.engine as unknown as { conflictEncounters: number }).conflictEncounters;

/** A deep copy that compares by value later; `undefined` (no such file or no such state) becomes `null`. */
const snapshot = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));

/** The chunk sizes of a body sent in pieces of the ceiling: the last piece is the rest. */
function chunksOf(length: number): number[] {
  const chunks: number[] = [];
  for (let sent = 0; sent < length; sent += BLOCK) chunks.push(Math.min(BLOCK, length - sent));
  return chunks;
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

interface HistoryRow { path: string; op: string }

/** A history store that keeps what the engine records, in the shape of SyncHistoryStore.record. */
function historyRecorder(): { rows: HistoryRow[]; store: Record<string, unknown> } {
  const rows: HistoryRow[] = [];
  const store = {
    record: (path: string, op: string): void => { rows.push({ path, op }); },
    save: async (): Promise<void> => undefined,
    recent: (): unknown[] => [],
  };
  return { rows, store };
}

/** A merge-base store that keeps what the engine puts in it, in the shape of the engine's `baseStore`. */
function baseStoreOf(initial: Array<[string, string]>) {
  const map = new Map<string, string>(initial);
  return {
    get: doubles.fn((p: string) => map.get(p)),
    set: doubles.fn((p: string, b: string) => { map.set(p, b); }),
    delete: doubles.fn((p: string) => { map.delete(p); }),
    requestSave: doubles.fn(),
    flush: doubles.fn(async () => undefined),
  };
}

// The two ways a file reaches a conflict: it is tracked (both sides changed since the last sync), or it is on both sides with
// no baseline (the first sync).
type Baseline = 'a tracked file' | 'a file seen for the first time';
const BASELINES: Baseline[] = ['a tracked file', 'a file seen for the first time'];

interface ConflictInput extends Pick<RangedWorldInput, 'settings' | 'isNextcloud' | 'hasAccountDav' | 'serverMode' | 'noChecksum' | 'engineOptions'> {
  path: string;
  local: string;
  remote: string;
  localMtime?: number;
  remoteMtime?: number;
  /** Defaults to a tracked file. */
  baseline?: Baseline;
}

/**
 * One file that differs on the two sides. A tracked file has `BASE` as its baseline, so the local edit and the remote edit are
 * both changes. The server can receive chunks (Nextcloud with the account DAV) unless the input says otherwise.
 */
async function conflictWorld(c: ConflictInput): Promise<RangedWorld> {
  const { path, local, remote, localMtime, remoteMtime, baseline, ...world } = c;
  const w = await buildRangedWorld({
    vault: [[path, local]], remote: [[path, remote]],
    ...(baseline === 'a file seen for the first time' ? {} : { state: [{ path, body: BASE }] }),
    hasAccountDav: true,
    ...world,
  });
  const localEntry = w.vault.get(path);
  const remoteEntry = w.remote.get(path);
  if (!localEntry || !remoteEntry) throw new Error(`the world has no ${path}`);
  localEntry.mtime = localMtime ?? LOCAL_MTIME;
  remoteEntry.mtime = remoteMtime ?? REMOTE_MTIME;
  return w;
}

describe.each(BASELINES)('[SPEC:RQC-17] %s over the ceiling with the same server checksum on both sides', (baseline) => {
  it.each([BIN, MD])('[SPEC:RQC-17] is identical: the state converges and no body is requested (%s)', async (path) => {
    const w = await conflictWorld({ path, local: OVER, remote: OVER, baseline });
    const overHash = await hashOf(OVER);

    await w.manual();

    expect(trafficOf(w, path)).toEqual([]);
    expect(w.vault.get(path)).toEqual({ body: OVER, mtime: LOCAL_MTIME });
    expect(w.remote.get(path)?.body).toBe(OVER);
    expect(w.stateDB.getFile(path)).toMatchObject({
      path, localHash: overHash, remoteId: overHash, idType: 'sha256', size: 3000, isConflicted: false,
    });
    expect(w.logs).not.toContain(keptLocalLine(path));
    expect(summaryOf(w)).toMatchObject({ conflictedCount: 0, uploadedCount: 0, downloadedCount: 0, errorCount: 0 });
    expect(summaryOf(w).ceilingSkippedPaths.size).toBe(0);
  });
});

describe.each(BASELINES)('[SPEC:RQC-17] %s over the ceiling with no server checksum', (baseline) => {
  it('[SPEC:RQC-17] is not judged identical, even when the bytes are the same: no body is fetched for a comparison', async () => {
    const w = await conflictWorld({ path: MD, local: OVER, remote: OVER, noChecksum: true, baseline });

    await w.manual();

    // Same size and no checksum: before the ceiling the remote body was fetched and compared. Now nothing travels.
    expect(trafficOf(w, MD)).toEqual([]);
    expect(w.vault.get(MD)).toEqual({ body: OVER, mtime: LOCAL_MTIME });
    expect(w.remote.get(MD)?.body).toBe(OVER);
    expect(logCount(w, keptLocalLine(MD))).toBe(1);
    expect(logCount(w, `conflict: content identical to the remote → state converged, no transfer → ${MD}`)).toBe(0);
    if (baseline === 'a tracked file') expect(w.stateDB.getFile(MD)).toMatchObject({ isConflicted: true });
    else expect(w.stateDB.getFile(MD)).toBeUndefined();
  });
});

describe('[SPEC:RQC-17] a file at or under the ceiling with no server checksum is compared by its bytes, as before', () => {
  it('[SPEC:RQC-17] fetches the remote body once, finds it identical and converges the state', async () => {
    const same = 'the same small body';
    const w = await conflictWorld({ path: BIN, local: same, remote: same, noChecksum: true });

    await w.manual();

    expect(requestsOf(w, 'GET', BIN)).toHaveLength(1);
    expect(requestsOf(w, 'RANGE', BIN)).toEqual([]);
    expect(w.stateDB.getFile(BIN)).toMatchObject({ localHash: await hashOf(same), isConflicted: false });
    expect(w.logs).not.toContain(keptLocalLine(BIN));
  });
});

// The sides of a conflict where a body is over the ceiling: both, only the remote, only the local.
const SIDES: Array<[string, string, string]> = [
  ['both sides over the ceiling', LOCAL_OVER, OVER],
  ['only the remote over the ceiling', SMALL_LOCAL, OVER],
  ['only the local over the ceiling', LOCAL_OVER, SMALL_REMOTE],
];

interface KeptRow { path: string; local: string; remote: string }
const KEPT_TABLE = [MD, TXT].flatMap((path) =>
  SIDES.map(([name, local, remote]): [string, KeptRow] => [`${path}, ${name}`, { path, local, remote }]));

describe('[SPEC:RQC-17] a markdown or merge-strategy file stays conflicted with the local content kept', () => {
  it.each(KEPT_TABLE)('[SPEC:RQC-17] %s: nothing is requested, nothing is written, and the file is flagged conflicted', async (_name, row) => {
    const w = await conflictWorld(row);
    const baseHash = await hashOf(BASE);

    await w.manual();

    // No body travels in either direction, and neither side is changed (the local mtime shows that nothing was written).
    expect(trafficOf(w, row.path)).toEqual([]);
    expect(w.vault.get(row.path)).toEqual({ body: row.local, mtime: LOCAL_MTIME });
    expect(w.remote.get(row.path)?.body).toBe(row.remote);
    expect(w.localAdapter.atomicWrite).not.toHaveBeenCalled();
    expect(w.localAdapter.atomicWriteBinary).not.toHaveBeenCalled();
    expect(w.localAdapter.beginStaging).not.toHaveBeenCalled();
    expect(w.stagingLeft()).toEqual([]);
    // The baseline is kept as it was and only the conflict flag is set, so the next sync sees the same divergence.
    expect(w.stateDB.getFile(row.path)).toMatchObject({ localHash: baseHash, remoteId: baseHash, isConflicted: true });
    expect(logCount(w, keptLocalLine(row.path))).toBe(1);
  });

  it('[SPEC:RQC-17] is neither a ceiling skip nor an error nor a retry; it is in the list of conflicts, and the conflict is counted once as decided', async () => {
    const w = await conflictWorld({ path: MD, local: LOCAL_OVER, remote: OVER });

    await w.manual();

    const summary = summaryOf(w);
    expect(summary.ceilingSkippedPaths.size).toBe(0);
    expect(summary.oversizeSkippedPaths.size).toBe(0);
    expect(skipLines(w)).toEqual([]);
    expect(summary).toMatchObject({ errorCount: 0, uploadedCount: 0, downloadedCount: 0, retriedFiles: [] });
    expect(summary.errors).toEqual([]);
    expect(retryQueueOf(w)).toEqual([]);
    expect(w.stateDB.countConflicted()).toBe(1);
    expect(conflictEncountersOf(w)).toBe(1);
  });

  it('[SPEC:RQC-17] counts as a conflict of the sync result and of the history, as a safe-hold conflict does', async () => {
    const history = historyRecorder();
    const w = await conflictWorld({
      path: MD, local: LOCAL_OVER, remote: OVER, engineOptions: { historyStore: history.store },
    });

    await w.manual();

    expect(summaryOf(w).conflictedCount).toBe(1);
    expect(history.rows.filter(r => r.path === MD).map(r => r.op)).toEqual(['conflicted']);
  });

  it('[SPEC:RQC-17] leaves the root ETag unarmed, so the next sync rescans and never uploads the kept local copy over the remote edit', async () => {
    // With an armed root ETag, the next sync would rebuild the remote side from the state (the old baseline), see a local-only
    // change and upload the local file over the other device's edit (docs/spec.md §8a.5).
    const ROOT_ETAG = 'root-etag-unchanged';
    const w = await conflictWorld({ path: MD, local: LOCAL_OVER, remote: OVER });
    w.client.getRootEtag.mockImplementation(async () => ROOT_ETAG);

    await w.manual();

    expect(w.stateDB.getRemoteRootEtag()).toBeNull();

    await w.manual();

    expect(trafficOf(w, MD)).toEqual([]);
    expect(w.remote.get(MD)?.body).toBe(OVER);
    expect(w.vault.get(MD)).toEqual({ body: LOCAL_OVER, mtime: LOCAL_MTIME });
    expect(logCount(w, keptLocalLine(MD))).toBe(2);
    expect(w.stateDB.getRemoteRootEtag()).toBeNull();
  });

  it('[SPEC:RQC-17] reaches the same decision at the next sync: still no request, both files untouched, one log line per sync', async () => {
    const w = await conflictWorld({ path: MD, local: LOCAL_OVER, remote: OVER });

    await w.manual();
    await w.manual();

    expect(trafficOf(w, MD)).toEqual([]);
    expect(w.vault.get(MD)).toEqual({ body: LOCAL_OVER, mtime: LOCAL_MTIME });
    expect(w.remote.get(MD)?.body).toBe(OVER);
    expect(logCount(w, keptLocalLine(MD))).toBe(2);
    expect(w.stateDB.countConflicted()).toBe(1);
    expect(conflictEncountersOf(w)).toBe(2);
    expect(summaryOf(w)).toMatchObject({ errorCount: 0, retriedFiles: [] });
  });

  it('[SPEC:RQC-17] a file on both sides with no baseline is kept as it is: nothing is requested and no state is written', async () => {
    const w = await conflictWorld({ path: MD, local: LOCAL_OVER, remote: OVER, baseline: 'a file seen for the first time' });

    await w.manual();
    await w.manual();

    expect(trafficOf(w, MD)).toEqual([]);
    expect(w.vault.get(MD)).toEqual({ body: LOCAL_OVER, mtime: LOCAL_MTIME });
    expect(w.remote.get(MD)?.body).toBe(OVER);
    expect(w.stateDB.getFile(MD)).toBeUndefined();
    expect(logCount(w, keptLocalLine(MD))).toBe(2);
    expect(summaryOf(w).ceilingSkippedPaths.size).toBe(0);
  });

  it('[SPEC:RQC-17] a markdown file stays conflicted whatever its body and frontmatter strategies are', async () => {
    const w = await conflictWorld({
      path: MD, local: LOCAL_OVER, remote: OVER,
      settings: { autoMergeFileStrategy: 'remote-win', frontmatterStrategy: 'remote-win' },
    });

    await w.manual();

    expect(trafficOf(w, MD)).toEqual([]);
    expect(w.vault.get(MD)).toEqual({ body: LOCAL_OVER, mtime: LOCAL_MTIME });
    expect(w.stateDB.getFile(MD)).toMatchObject({ isConflicted: true });
    expect(logCount(w, keptLocalLine(MD))).toBe(1);
  });
});

interface WinRow {
  strategy: 'remote-win' | 'local-win' | 'biggest-size' | 'latest-mtime';
  local: string;
  localMtime?: number;
}

// Each row makes the remote (3000 bytes, mtime 7000) the winner of a conflict on a file that is not markdown or merge.
const REMOTE_WINS: Array<[string, WinRow]> = [
  ['remote-win', { strategy: 'remote-win', local: LOCAL_OVER }],
  ['biggest-size, the remote is bigger', { strategy: 'biggest-size', local: LOCAL_OVER }],
  ['latest-mtime, the remote is newer', { strategy: 'latest-mtime', local: LOCAL_OVER, localMtime: LOCAL_MTIME }],
];
// Each row makes the local file the winner of the same conflict.
const LOCAL_WINS: Array<[string, WinRow]> = [
  ['local-win', { strategy: 'local-win', local: LOCAL_OVER }],
  ['biggest-size, the local is bigger', { strategy: 'biggest-size', local: LOCAL_BIGGER }],
  ['latest-mtime, the local is newer', { strategy: 'latest-mtime', local: LOCAL_OVER, localMtime: NEWER_LOCAL_MTIME }],
];

describe('[SPEC:RQC-17] a strategy other than merge decides as usual: a remote win is a ranged write', () => {
  it.each(REMOTE_WINS)('[SPEC:RQC-17] %s: the remote body arrives in blocks, with no whole-body GET and no upload', async (_name, row) => {
    const history = historyRecorder();
    const w = await conflictWorld({
      path: BIN, local: row.local, remote: OVER, localMtime: row.localMtime,
      settings: { otherFileStrategy: row.strategy }, engineOptions: { historyStore: history.store },
    });
    const overHash = await hashOf(OVER);

    await w.manual();

    expect(requestsOf(w, 'GET', BIN)).toEqual([]);
    expect(requestsOf(w, 'RANGE', BIN).map(r => r.range)).toEqual(OVER_RANGES);
    expect(requestsOf(w, 'PUT', BIN)).toEqual([]);
    expect(requestsOf(w, 'CHUNK', BIN)).toEqual([]);
    expect(w.vault.get(BIN)?.body).toBe(OVER);
    expect(w.remote.get(BIN)?.body).toBe(OVER);
    expect(w.stagingLeft()).toEqual([]);
    // The state converges on the remote body, as after a whole-body prefer-remote resolution.
    expect(w.stateDB.getFile(BIN)).toMatchObject({
      path: BIN, localHash: overHash, remoteId: overHash, idType: 'sha256', size: 3000, isConflicted: false,
    });
    expect(summaryOf(w)).toMatchObject({ downloadedCount: 1, uploadedCount: 0, errorCount: 0 });
    expect(summaryOf(w).ceilingSkippedPaths.size).toBe(0);
    expect(history.rows.filter(r => r.path === BIN).map(r => r.op)).toEqual(['remote-wins']);
    expect(logCount(w, keptLocalLine(BIN))).toBe(0);
    expect(conflictEncountersOf(w)).toBe(1);
  });

  it('[SPEC:RQC-17] a remote win over a smaller remote body (at or under the ceiling) while the local file is over is one ordinary GET', async () => {
    const w = await conflictWorld({ path: BIN, local: LOCAL_OVER, remote: SMALL_REMOTE, settings: { otherFileStrategy: 'remote-win' } });

    await w.manual();

    expect(requestsOf(w, 'GET', BIN)).toHaveLength(1);
    expect(requestsOf(w, 'RANGE', BIN)).toEqual([]);
    expect(w.localAdapter.beginStaging).not.toHaveBeenCalled();
    expect(w.vault.get(BIN)?.body).toBe(SMALL_REMOTE);
    expect(w.stateDB.getFile(BIN)).toMatchObject({ localHash: await hashOf(SMALL_REMOTE), isConflicted: false });
  });

  it('[SPEC:RQC-17] a text file of the Auto Merge File types whose strategy is remote-win is a ranged write too', async () => {
    const w = await conflictWorld({ path: TXT, local: LOCAL_OVER, remote: OVER, settings: { autoMergeFileStrategy: 'remote-win' } });

    await w.manual();

    expect(requestsOf(w, 'GET', TXT)).toEqual([]);
    expect(requestsOf(w, 'RANGE', TXT).map(r => r.range)).toEqual(OVER_RANGES);
    expect(w.vault.get(TXT)?.body).toBe(OVER);
    expect(logCount(w, keptLocalLine(TXT))).toBe(0);
  });

  it('[SPEC:RQC-17] a remote win is deferred, and not counted as decided, when the local file is edited while the blocks arrive', async () => {
    const w = await conflictWorld({ path: BIN, local: LOCAL_OVER, remote: OVER, settings: { otherFileStrategy: 'remote-win' } });
    observeRanges(w, (path, start) => {
      if (path === BIN && start === BLOCK) w.vault.set(BIN, { body: EDIT, mtime: EDIT_MTIME });
    });

    await w.manual();

    // The edit is kept, the temporary file is gone, nothing is recorded as a download, and the path is retried.
    expect(requestsOf(w, 'GET', BIN)).toEqual([]);
    expect(requestsOf(w, 'RANGE', BIN)).toHaveLength(3);
    expect(w.vault.get(BIN)).toEqual({ body: EDIT, mtime: EDIT_MTIME });
    expect(w.stagingLeft()).toEqual([]);
    expect(w.localAdapter.atomicWriteBinary).not.toHaveBeenCalled();
    expect(w.logs).toContain(`conflict: deferred — "${BIN}" changed locally during the transfer → re-evaluated next sync`);
    expect(summaryOf(w)).toMatchObject({ downloadedCount: 0, errorCount: 0 });
    expect(retryQueueOf(w)).toContain(BIN);
    expect(conflictEncountersOf(w)).toBe(0);
  });

  describe('[SPEC:RQC-17] a server that cannot send ranges', () => {
    it('[SPEC:RQC-17] a remote win is a download skip: no whole-body GET, both sides and the state unchanged, not a conflict, not retried', async () => {
      const w = await conflictWorld({
        path: BIN, local: LOCAL_OVER, remote: OVER, settings: { otherFileStrategy: 'remote-win' }, serverMode: 'ignore-range',
      });
      const localBefore = snapshot(w.vault.get(BIN));
      const stateBefore = snapshot(w.stateDB.getFile(BIN));

      await w.manual();

      expect(requestsOf(w, 'GET')).toEqual([]);
      expect(requestsOf(w, 'RANGE', BIN)).toEqual([]);
      expect(requestsOf(w, 'PUT', BIN)).toEqual([]);
      expect(requestsOf(w, 'CHUNK', BIN)).toEqual([]);
      expect(snapshot(w.vault.get(BIN))).toEqual(localBefore);
      expect(w.remote.get(BIN)?.body).toBe(OVER);
      expect(snapshot(w.stateDB.getFile(BIN))).toEqual(stateBefore);
      expect(w.stagingLeft()).toEqual([]);
      expect([...summaryOf(w).ceilingSkippedPaths]).toEqual([BIN]);
      expect(skipLines(w)).toEqual([`request-limit: skipped download (3000B > ${CEILING_MB}MB, no-partial-response) → ${BIN}`]);
      expect(summaryOf(w)).toMatchObject({ errorCount: 0, downloadedCount: 0, uploadedCount: 0 });
      expect(retryQueueOf(w)).toEqual([]);
      expect(conflictEncountersOf(w)).toBe(0);
    });

    it('[SPEC:RQC-17] converges by itself once the server answers ranges: the next sync writes the remote body in blocks', async () => {
      const w = await conflictWorld({
        path: BIN, local: LOCAL_OVER, remote: OVER, settings: { otherFileStrategy: 'remote-win' }, serverMode: 'ignore-range',
      });
      await w.manual();
      w.setServerMode('ranges');

      await w.manual();

      const overHash = await hashOf(OVER);
      expect(requestsOf(w, 'GET')).toEqual([]);
      expect(requestsOf(w, 'RANGE', BIN).map(r => r.range)).toEqual(OVER_RANGES);
      expect(w.vault.get(BIN)?.body).toBe(OVER);
      expect(w.stateDB.getFile(BIN)).toMatchObject({ localHash: overHash, remoteId: overHash, isConflicted: false });
      expect(summaryOf(w)).toMatchObject({ downloadedCount: 1, errorCount: 0 });
      expect(skipLines(w)).toHaveLength(1);
    });
  });
});

describe('[SPEC:RQC-17] a strategy other than merge decides as usual: a local win is a ceiling upload', () => {
  it.each(LOCAL_WINS)('[SPEC:RQC-17] %s: the local body is sent in chunks no bigger than the ceiling, with no PUT and no download', async (_name, row) => {
    const history = historyRecorder();
    const w = await conflictWorld({
      path: BIN, local: row.local, remote: OVER, localMtime: row.localMtime,
      settings: { otherFileStrategy: row.strategy }, engineOptions: { historyStore: history.store },
    });
    const localHash = await hashOf(row.local);
    const length = enc.encode(row.local).length;

    await w.manual();

    const chunks = requestsOf(w, 'CHUNK', BIN).map(r => r.bytes ?? 0);
    expect(chunks).toEqual(chunksOf(length));
    expect(Math.max(...chunks)).toBeLessThanOrEqual(BLOCK);
    expect(requestsOf(w, 'PUT', BIN)).toEqual([]);
    expect(requestsOf(w, 'GET', BIN)).toEqual([]);
    expect(requestsOf(w, 'RANGE', BIN)).toEqual([]);
    expect(w.remote.get(BIN)?.body).toBe(row.local);
    expect(w.vault.get(BIN)?.body).toBe(row.local);
    expect(w.stateDB.getFile(BIN)).toMatchObject({
      path: BIN, localHash, remoteId: localHash, idType: 'sha256', size: length, isConflicted: false,
    });
    expect(summaryOf(w)).toMatchObject({ uploadedCount: 1, downloadedCount: 0, errorCount: 0 });
    expect(summaryOf(w).ceilingSkippedPaths.size).toBe(0);
    expect(history.rows.filter(r => r.path === BIN).map(r => r.op)).toEqual(['local-wins']);
    expect(retryQueueOf(w)).toEqual([]);
    expect(logCount(w, keptLocalLine(BIN))).toBe(0);
  });

  it('[SPEC:RQC-17] a local win with a local body at or under the ceiling is one PUT even when the remote is over', async () => {
    const w = await conflictWorld({ path: BIN, local: SMALL_LOCAL, remote: OVER, settings: { otherFileStrategy: 'local-win' } });

    await w.manual();

    expect(requestsOf(w, 'PUT', BIN).map(r => r.bytes)).toEqual([enc.encode(SMALL_LOCAL).length]);
    expect(requestsOf(w, 'CHUNK', BIN)).toEqual([]);
    expect(requestsOf(w, 'GET', BIN)).toEqual([]);
    expect(requestsOf(w, 'RANGE', BIN)).toEqual([]);
    expect(w.remote.get(BIN)?.body).toBe(SMALL_LOCAL);
  });

  it('[SPEC:RQC-17] a text file of the Auto Merge File types whose strategy is local-win is a ceiling upload too', async () => {
    const w = await conflictWorld({ path: TXT, local: LOCAL_OVER, remote: OVER, settings: { autoMergeFileStrategy: 'local-win' } });

    await w.manual();

    expect(requestsOf(w, 'CHUNK', TXT).map(r => r.bytes)).toEqual(chunksOf(2500));
    expect(requestsOf(w, 'PUT', TXT)).toEqual([]);
    expect(requestsOf(w, 'GET', TXT)).toEqual([]);
    expect(w.remote.get(TXT)?.body).toBe(LOCAL_OVER);
    expect(logCount(w, keptLocalLine(TXT))).toBe(0);
  });
});

describe('[SPEC:RQC-17] a local win where the server cannot receive chunks', () => {
  const NO_CHUNKS = { isNextcloud: false, hasAccountDav: false } as const;

  it('[SPEC:RQC-17] is an upload skip: no PUT and no chunk, both sides and the state unchanged, counted once, not an error, not retried', async () => {
    const w = await conflictWorld({ path: BIN, local: LOCAL_OVER, remote: OVER, settings: { otherFileStrategy: 'local-win' }, ...NO_CHUNKS });
    const localBefore = snapshot(w.vault.get(BIN));
    const stateBefore = snapshot(w.stateDB.getFile(BIN));

    await w.manual();

    expect(trafficOf(w, BIN)).toEqual([]);
    expect(snapshot(w.vault.get(BIN))).toEqual(localBefore);
    expect(w.remote.get(BIN)?.body).toBe(OVER);
    expect(snapshot(w.stateDB.getFile(BIN))).toEqual(stateBefore);
    const summary = summaryOf(w);
    expect([...summary.ceilingSkippedPaths]).toEqual([BIN]);
    expect(summary.oversizeSkippedPaths.size).toBe(0);
    expect(skipLines(w)).toEqual([`request-limit: skipped upload (2500B > ${CEILING_MB}MB, chunked-upload-unavailable) → ${BIN}`]);
    expect(summary).toMatchObject({ errorCount: 0, uploadedCount: 0, downloadedCount: 0, retriedFiles: [] });
    expect(summary.errors).toEqual([]);
    expect(retryQueueOf(w)).toEqual([]);
  });

  it('[SPEC:RQC-17] converges by itself once the ceiling no longer applies: the next sync sends one PUT, and the sync after sends nothing', async () => {
    const w = await conflictWorld({ path: BIN, local: LOCAL_OVER, remote: OVER, settings: { otherFileStrategy: 'local-win' }, ...NO_CHUNKS });
    await w.manual();
    w.settings.maxRequestSizeMB = 0;

    await w.manual();

    const localHash = await hashOf(LOCAL_OVER);
    expect(requestsOf(w, 'PUT', BIN).map(r => r.bytes)).toEqual([2500]);
    expect(requestsOf(w, 'CHUNK', BIN)).toEqual([]);
    expect(w.remote.get(BIN)?.body).toBe(LOCAL_OVER);
    expect(w.stateDB.getFile(BIN)).toMatchObject({ localHash, remoteId: localHash, isConflicted: false });
    expect(summaryOf(w)).toMatchObject({ uploadedCount: 1, errorCount: 0, retriedFiles: [] });
    expect(skipLines(w)).toHaveLength(1);

    const requestsAfterHeal = w.requests.length;
    await w.manual();

    expect(w.requests).toHaveLength(requestsAfterHeal);
    expect(summaryOf(w)).toMatchObject({ uploadedCount: 0, downloadedCount: 0, errorCount: 0 });
  });
});

describe('[SPEC:RQC-17] a conflict with both sides at or under the ceiling is unchanged', () => {
  const NOTE_BASE = 'line one\nline two\nline three\nline four\n';
  const NOTE_LOCAL = 'line one edited locally\nline two\nline three\nline four\n';
  const NOTE_REMOTE = 'line one\nline two\nline three\nline four edited remotely\n';

  it('[SPEC:RQC-17] a markdown conflict is merged, and the merged body is uploaded in one PUT', async () => {
    const baseStore = baseStoreOf([[MD, NOTE_BASE]]);
    const w = await conflictWorld({ path: MD, local: NOTE_LOCAL, remote: NOTE_REMOTE, engineOptions: { baseStore } });

    await w.manual();

    expect(requestsOf(w, 'GET', MD)).toHaveLength(1);
    expect(requestsOf(w, 'PUT', MD)).toHaveLength(1);
    expect(requestsOf(w, 'CHUNK', MD)).toEqual([]);
    expect(requestsOf(w, 'RANGE', MD)).toEqual([]);
    const merged = w.vault.get(MD)?.body ?? '';
    expect(merged).toContain('line one edited locally');
    expect(merged).toContain('line four edited remotely');
    expect(w.remote.get(MD)?.body).toBe(merged);
    expect(w.stateDB.getFile(MD)).toMatchObject({ localHash: await hashOf(merged), isConflicted: false });
    expect(summaryOf(w)).toMatchObject({ mergedCount: 1, conflictedCount: 0, errorCount: 0 });
    expect(w.logs).not.toContain(keptLocalLine(MD));
  });

  it('[SPEC:RQC-17] a remote win is one whole-body GET and no range request', async () => {
    const w = await conflictWorld({ path: BIN, local: SMALL_LOCAL, remote: SMALL_REMOTE, settings: { otherFileStrategy: 'remote-win' } });

    await w.manual();

    expect(requestsOf(w, 'GET', BIN)).toHaveLength(1);
    expect(requestsOf(w, 'RANGE', BIN)).toEqual([]);
    expect(w.localAdapter.beginStaging).not.toHaveBeenCalled();
    expect(w.vault.get(BIN)?.body).toBe(SMALL_REMOTE);
    expect(w.stateDB.getFile(BIN)).toMatchObject({ localHash: await hashOf(SMALL_REMOTE), isConflicted: false });
  });

  it('[SPEC:RQC-17] a local win is one PUT and no chunk', async () => {
    const w = await conflictWorld({ path: BIN, local: SMALL_LOCAL, remote: SMALL_REMOTE, settings: { otherFileStrategy: 'local-win' } });

    await w.manual();

    expect(requestsOf(w, 'PUT', BIN).map(r => r.bytes)).toEqual([enc.encode(SMALL_LOCAL).length]);
    expect(requestsOf(w, 'CHUNK', BIN)).toEqual([]);
    expect(w.remote.get(BIN)?.body).toBe(SMALL_LOCAL);
  });

  it('[SPEC:RQC-17] a markdown conflict of two bodies of exactly the ceiling is merged, not kept: exactly the ceiling is not over it', async () => {
    const w = await conflictWorld({ path: MD, local: AT, remote: 'b'.repeat(BLOCK) });

    await w.manual();

    expect(requestsOf(w, 'GET', MD)).toHaveLength(1);
    expect(requestsOf(w, 'RANGE', MD)).toEqual([]);
    expect(w.logs).not.toContain(keptLocalLine(MD));
  });

  it('[SPEC:RQC-17] a markdown conflict where the local body is one byte over the ceiling is kept', async () => {
    const w = await conflictWorld({ path: MD, local: `${AT}a`, remote: SMALL_REMOTE });

    await w.manual();

    expect(trafficOf(w, MD)).toEqual([]);
    expect(logCount(w, keptLocalLine(MD))).toBe(1);
  });

  it.each([[BLOCK, 1], [BLOCK + 1, 2]])('[SPEC:RQC-17] a remote win of a %i-byte remote body takes %i request(s) for the body: only one byte over the ceiling is ranged', async (size, bodyRequests) => {
    const w = await conflictWorld({
      path: BIN, local: SMALL_LOCAL, remote: 'a'.repeat(size), settings: { otherFileStrategy: 'remote-win' },
    });

    await w.manual();

    if (size > BLOCK) {
      expect(requestsOf(w, 'GET', BIN)).toEqual([]);
      expect(requestsOf(w, 'RANGE', BIN)).toHaveLength(bodyRequests);
    } else {
      expect(requestsOf(w, 'GET', BIN)).toHaveLength(bodyRequests);
      expect(requestsOf(w, 'RANGE', BIN)).toEqual([]);
    }
    expect(w.vault.get(BIN)?.body).toBe('a'.repeat(size));
  });

  it.each([[BLOCK, [BLOCK]], [BLOCK + 1, [BLOCK, 1]]])('[SPEC:RQC-17] a local win of a %i-byte local body is sent as the pieces %j: only one byte over the ceiling is chunked', async (size, pieces) => {
    const w = await conflictWorld({
      path: BIN, local: 'a'.repeat(size), remote: SMALL_REMOTE, settings: { otherFileStrategy: 'local-win' },
    });

    await w.manual();

    if (size > BLOCK) {
      expect(requestsOf(w, 'CHUNK', BIN).map(r => r.bytes)).toEqual(pieces);
      expect(requestsOf(w, 'PUT', BIN)).toEqual([]);
    } else {
      expect(requestsOf(w, 'PUT', BIN).map(r => r.bytes)).toEqual(pieces);
      expect(requestsOf(w, 'CHUNK', BIN)).toEqual([]);
    }
    expect(w.remote.get(BIN)?.body).toBe('a'.repeat(size));
  });

  it.each([
    ['a remote win', 'remote-win' as const],
    ['a local win', 'local-win' as const],
  ])('[SPEC:RQC-17] with the ceiling at 0, %s of bodies of any size is a whole-body request, and no probe or chunk is sent', async (_name, strategy) => {
    const w = await conflictWorld({
      path: BIN, local: LOCAL_OVER, remote: OVER, settings: { maxRequestSizeMB: 0, otherFileStrategy: strategy },
    });

    await w.manual();

    expect(requestsOf(w, 'RANGE')).toEqual([]);
    expect(requestsOf(w, 'CHUNK')).toEqual([]);
    if (strategy === 'remote-win') {
      expect(requestsOf(w, 'GET', BIN)).toHaveLength(1);
      expect(requestsOf(w, 'PUT', BIN)).toEqual([]);
      expect(w.vault.get(BIN)?.body).toBe(OVER);
    } else {
      expect(requestsOf(w, 'PUT', BIN).map(r => r.bytes)).toEqual([2500]);
      expect(requestsOf(w, 'GET', BIN)).toEqual([]);
      expect(w.remote.get(BIN)?.body).toBe(LOCAL_OVER);
    }
  });
});
