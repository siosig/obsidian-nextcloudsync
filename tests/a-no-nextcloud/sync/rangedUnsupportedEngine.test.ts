// Engine-level tests for a file over the request ceiling that the server cannot send in parts (docs/spec.md §9.4b). When the
// server ignores ranges, re-encodes the body, answers a wrong Content-Range, fails If-Match on an unchanged ETag, offers only a
// weak ETag, or no file can be used to probe it, the file is skipped: no whole-body request, local and state unchanged, not an
// error and not retried. The next sync probes again, so once the cause is gone or the ceiling is 0 the file arrives and the
// state converges. A manual sync shows one notice for the skips, an automatic sync only logs them. Runs the real SyncEngine
// over the shared in-memory vault and range-capable fake server.
import { describe, it, expect, beforeEach, doubles } from '../../testkit';
import type { CeilingSkipReason } from '../../../src/types';
import { OVERSIZE_SKIP_NOTICE_MS, oversizeSkipNoticeText } from '../../../src/sync/session/OversizeSkipNotifier';
import { sha256 } from '../../../src/util/hash';
import { CEILING_MB, OVER, PROBE_BODY, PROBE_PATH, buildRangedWorld } from '../support/rangedWorld';
import type { RangedWorld, RangedWorldInput, RecordedRequest } from '../support/rangedWorld';
import { Notice } from '../support/obsidian';

const enc = new TextEncoder();
const hashOf = (s: string): Promise<string> => sha256(enc.encode(s).buffer as ArrayBuffer);

// floor(0.001 x 1048576) = 1048 bytes: the ceiling and the block size. OVER (3000 bytes) is three blocks.
const OVER_RANGES = ['bytes=0-1047', 'bytes=1048-2095', 'bytes=2096-2999'];
const LOCAL_MTIME = 1_000;
const REMOTE_MTIME = 7_000;
// 1500 bytes: over the ceiling (1048) and under a "Maximum file size" of 0.002 MB (2097 bytes).
const MID = 'm'.repeat(1500);
const FILE_LIMIT_MB = 0.002;

// The notice of a manual sync with ceiling skips (docs/spec.md §9.4b); the ceiling is 0.001 MB in these tests.
const NOTICE_ONE = '⚠️ Skipped 1 file over the 0.001 MB request size limit: it could not be transferred in parts. '
  + 'Set "Maximum request size (MB)" to 0 to transfer it in one request (this can crash the app on mobile).';
const NOTICE_TWO = '⚠️ Skipped 2 files over the 0.001 MB request size limit: they could not be transferred in parts. '
  + 'Set "Maximum request size (MB)" to 0 to transfer them in one request (this can crash the app on mobile).';
const SKIP_NOTICE_PREFIX = '⚠️ Skipped ';

type Trigger = 'manual' | 'automatic';

// Obsidian's Notice mock accumulates across tests; every case starts from an empty list.
beforeEach(() => {
  (globalThis as { navigator?: unknown }).navigator ??= {};
  Notice.instances.length = 0;
});

function requestsOf(w: RangedWorld, kind: RecordedRequest['kind'], path?: string): RecordedRequest[] {
  return w.requests.filter(r => r.kind === kind && (path === undefined || r.path === path));
}

const logLines = (w: RangedWorld, prefix: string): string[] => w.logs.filter(l => l.startsWith(prefix));
const skipLines = (w: RangedWorld): string[] => logLines(w, 'request-limit: skipped ');
const sessionLines = (w: RangedWorld): string[] => logLines(w, 'request-limit: session total=');
const sizeSessionLines = (w: RangedWorld): string[] => logLines(w, 'size-limit: session total=');

function skipLine(direction: 'download' | 'upload', sizeBytes: number, reason: CeilingSkipReason, path: string): string {
  return `request-limit: skipped ${direction} (${sizeBytes}B > ${CEILING_MB}MB, ${reason}) → ${path}`;
}

function sessionLine(total: number, trigger: Trigger): string {
  return `request-limit: session total=${total} trigger=${trigger} notice=${trigger === 'manual' ? 'shown' : 'suppressed'}`;
}

/** The notices about files over the request ceiling, as shown (message and display time). */
function ceilingNotices(): Array<{ message: string; timeout: number | undefined }> {
  return Notice.instances.filter(n => n.message.includes('request size limit')).map(n => ({ message: n.message, timeout: n.timeout }));
}

/** Every "Skipped N file(s) ..." notice (size limit, request ceiling), in the order they were shown. */
function skipNotices(): string[] {
  return Notice.instances.filter(n => n.message.startsWith(SKIP_NOTICE_PREFIX)).map(n => n.message);
}

const retryQueueOf = (w: RangedWorld): string[] => (w.engine as unknown as { retryQueue: string[] }).retryQueue;

/** A deep copy that compares by value later; `undefined` (no such file or no such state) becomes `null`. */
const snapshot = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));

/** A status bar that records what the engine tells it; `onComplete` runs when the result is shown. */
function recordingStatusBar(onComplete: () => void = () => undefined) {
  return {
    setStatus: doubles.fn(),
    setProgress: doubles.fn(),
    setSyncComplete: doubles.fn((..._args: unknown[]): void => { onComplete(); }),
  };
}

// The two shapes of a download over the ceiling: a file the vault does not have, and a tracked file whose remote body changed.
type Shape = 'a new file' | 'an update of a tracked file';
const SHAPES: Shape[] = ['a new file', 'an update of a tracked file'];

function shapeInput(shape: Shape): RangedWorldInput {
  return shape === 'a new file'
    ? { remote: [['big.bin', OVER]] }
    : { vault: [['big.bin', 'base']], remote: [['big.bin', OVER]], state: [{ path: 'big.bin', body: 'base' }] };
}

/** Why the server cannot send the file in parts, how to make the world so, and what the first sync does about it. */
interface Cause {
  name: string;
  input: Partial<RangedWorldInput>;
  /** Runs on the built world, before the first sync. */
  prepare?: (w: RangedWorld) => void;
  /** Takes the cause away on the same world, so that the next sync can use ranges. */
  heal?: (w: RangedWorld) => void;
  reason: CeilingSkipReason;
  /** Range requests of one sync: the probe asked, or none when no probe can be sent. */
  probes: number;
}

const dropProbeFile = (w: RangedWorld): void => {
  w.vault.delete(PROBE_PATH);
  w.remote.delete(PROBE_PATH);
};
const restoreProbeFile = (w: RangedWorld): void => {
  w.vault.set(PROBE_PATH, { body: PROBE_BODY, mtime: LOCAL_MTIME });
  w.remote.set(PROBE_PATH, { body: PROBE_BODY, mtime: LOCAL_MTIME });
};

const CAUSES: Cause[] = [
  {
    name: 'the server ignores the Range header (200)', input: { serverMode: 'ignore-range' },
    heal: (w) => w.setServerMode('ranges'), reason: 'no-partial-response', probes: 1,
  },
  {
    name: 'the server re-encodes the body (Content-Encoding)', input: { serverMode: 'content-encoding' },
    heal: (w) => w.setServerMode('ranges'), reason: 'content-encoding', probes: 1,
  },
  {
    name: 'the server answers a wrong Content-Range', input: { serverMode: 'bad-content-range' },
    heal: (w) => w.setServerMode('ranges'), reason: 'content-range-mismatch', probes: 1,
  },
  {
    name: 'the server fails If-Match on an unchanged ETag (412)', input: { serverMode: 'stale-412' },
    heal: (w) => w.setServerMode('ranges'), reason: 'if-match-mismatch', probes: 1,
  },
  { name: 'the file has only a weak ETag', input: { weakEtag: true }, reason: 'weak-etag', probes: 0 },
  {
    name: 'no file can be used to probe the server', input: {}, prepare: dropProbeFile, heal: restoreProbeFile,
    reason: 'unknown', probes: 0,
  },
];

const CAUSE_TABLE = CAUSES.map((c): [string, Cause] => [c.name, c]);
const HEALABLE_TABLE = CAUSES.filter(c => c.heal !== undefined).map((c): [string, Cause] => [c.name, c]);

/** `big.bin` (3000 bytes, over the ceiling) in the given shape, on a server that has the given cause. */
async function buildCauseWorld(cause: Cause, shape: Shape, engineOptions?: Record<string, unknown>): Promise<RangedWorld> {
  const w = await buildRangedWorld({ ...shapeInput(shape), ...cause.input, ...(engineOptions ? { engineOptions } : {}) });
  w.remote.get('big.bin')!.mtime = REMOTE_MTIME;
  cause.prepare?.(w);
  return w;
}

describe.each(CAUSE_TABLE)('[SPEC:RQC-10] %s', (_name, cause) => {
  const expectedSkipLine = skipLine('download', 3000, cause.reason, 'big.bin');

  describe.each(SHAPES)('%s over the ceiling', (shape) => {
    it('[SPEC:RQC-10] is skipped: no whole-body request, local and state unchanged, not an error, not retried', async () => {
      const w = await buildCauseWorld(cause, shape);
      const localBefore = snapshot(w.vault.get('big.bin'));
      const stateBefore = snapshot(w.stateDB.getFile('big.bin'));
      const filesBefore = [...w.vault.keys()].sort();

      await w.manual();

      // Nothing travels in either direction for the file: no whole-body GET, no PUT, no chunk.
      expect(requestsOf(w, 'GET')).toEqual([]);
      expect(requestsOf(w, 'PUT')).toEqual([]);
      expect(requestsOf(w, 'CHUNK')).toEqual([]);
      // Local and state are what they were, and no temporary file was started.
      expect(snapshot(w.vault.get('big.bin'))).toEqual(localBefore);
      expect([...w.vault.keys()].sort()).toEqual(filesBefore);
      expect(snapshot(w.stateDB.getFile('big.bin'))).toEqual(stateBefore);
      expect(w.remote.get('big.bin')?.body).toBe(OVER);
      expect(w.localAdapter.atomicWriteBinary).not.toHaveBeenCalled();
      expect(w.localAdapter.beginStaging).not.toHaveBeenCalled();
      expect(w.stagingLeft()).toEqual([]);
      // Not an error and not queued for a retry; counted as a ceiling skip, not as a size-limit skip.
      const summary = w.engine.getLastSessionSummary();
      expect(summary).toMatchObject({ errorCount: 0, downloadedCount: 0, uploadedCount: 0, retriedFiles: [] });
      expect(summary?.errors).toEqual([]);
      expect(retryQueueOf(w)).toEqual([]);
      expect([...(summary?.ceilingSkippedPaths ?? [])]).toEqual(['big.bin']);
      expect(summary?.oversizeSkippedPaths.size).toBe(0);
      expect(skipLines(w)).toEqual([expectedSkipLine]);
      // The probe asks probe.md once; with a weak ETag or without a probe file no range request is sent at all.
      expect(requestsOf(w, 'RANGE').map(r => `${r.path} ${r.range}`))
        .toEqual(Array.from({ length: cause.probes }, () => `${PROBE_PATH} bytes=0-1`));
    });

    it('[SPEC:RQC-10] the next sync probes again and skips again, with one log line per sync and still no error', async () => {
      const w = await buildCauseWorld(cause, shape);

      await w.manual();
      await w.manual();

      expect(requestsOf(w, 'RANGE', PROBE_PATH)).toHaveLength(2 * cause.probes);
      expect(requestsOf(w, 'GET')).toEqual([]);
      expect(w.vault.get('big.bin')?.body).toBe(shape === 'a new file' ? undefined : 'base');
      expect(skipLines(w)).toEqual([expectedSkipLine, expectedSkipLine]);
      expect(w.engine.getLastSessionSummary()).toMatchObject({ errorCount: 0, retriedFiles: [] });
      expect([...(w.engine.getLastSessionSummary()?.ceilingSkippedPaths ?? [])]).toEqual(['big.bin']);
      expect(retryQueueOf(w)).toEqual([]);
    });
  });
});

describe.each(HEALABLE_TABLE)('[SPEC:RQC-10] %s, and then it answers ranges', (_name, cause) => {
  describe.each(SHAPES)('%s over the ceiling', (shape) => {
    it('[SPEC:RQC-10] the next sync sends a new probe, the file arrives in ranges and converges, and the sync after writes nothing', async () => {
      const heal = cause.heal;
      if (!heal) throw new Error('the cause cannot be healed');
      const w = await buildCauseWorld(cause, shape);
      await w.manual();
      expect(requestsOf(w, 'RANGE', 'big.bin')).toEqual([]);
      heal(w);

      await w.manual();

      // A new probe request was sent (the verdict of the earlier sync was forgotten), then the three blocks.
      expect(requestsOf(w, 'RANGE', PROBE_PATH)).toHaveLength(cause.probes + 1);
      expect(requestsOf(w, 'RANGE', 'big.bin').map(r => r.range)).toEqual(OVER_RANGES);
      expect(requestsOf(w, 'GET')).toEqual([]);
      const overHash = await hashOf(OVER);
      expect(w.vault.get('big.bin')?.body).toBe(OVER);
      expect(w.stateDB.getFile('big.bin')).toMatchObject({
        path: 'big.bin', localHash: overHash, remoteId: overHash, idType: 'sha256', size: 3000, isConflicted: false,
      });
      expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 1, errorCount: 0, retriedFiles: [] });
      expect(w.stagingLeft()).toEqual([]);
      expect(skipLines(w)).toHaveLength(1);

      // Converged: the next sync requests nothing and writes nothing.
      const requestsAfterHeal = w.requests.length;
      const stagingsAfterHeal = w.localAdapter.beginStaging.mock.calls.length;
      await w.manual();

      expect(w.requests).toHaveLength(requestsAfterHeal);
      expect(w.localAdapter.beginStaging.mock.calls).toHaveLength(stagingsAfterHeal);
      expect(w.localAdapter.atomicWriteBinary).not.toHaveBeenCalled();
      expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 0, uploadedCount: 0, errorCount: 0 });
      expect(w.vault.get('big.bin')?.body).toBe(OVER);
      expect(skipLines(w)).toHaveLength(1);
    });
  });
});

describe.each(CAUSE_TABLE)('[SPEC:RQC-10] %s, and then the ceiling is 0', (_name, cause) => {
  describe.each(SHAPES)('%s over the ceiling', (shape) => {
    it('[SPEC:RQC-10] the next sync fetches the file in one GET and converges, with no new range request', async () => {
      const w = await buildCauseWorld(cause, shape);
      await w.manual();
      const rangeRequestsBefore = requestsOf(w, 'RANGE').length;
      expect(rangeRequestsBefore).toBe(cause.probes);

      w.settings.maxRequestSizeMB = 0;
      await w.manual();

      expect(requestsOf(w, 'GET', 'big.bin')).toHaveLength(1);
      expect(requestsOf(w, 'RANGE')).toHaveLength(rangeRequestsBefore);
      const overHash = await hashOf(OVER);
      expect(w.vault.get('big.bin')?.body).toBe(OVER);
      expect(w.stateDB.getFile('big.bin')).toMatchObject({
        path: 'big.bin', localHash: overHash, remoteId: overHash, idType: 'sha256', size: 3000, isConflicted: false,
      });
      expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 1, errorCount: 0, retriedFiles: [] });
      expect(w.engine.getLastSessionSummary()?.ceilingSkippedPaths.size).toBe(0);
      expect(w.stagingLeft()).toEqual([]);

      // Converged: the next sync requests nothing and writes nothing.
      const requestsAfter = w.requests.length;
      await w.manual();

      expect(w.requests).toHaveLength(requestsAfter);
      expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 0, uploadedCount: 0, errorCount: 0 });
      expect(w.vault.get('big.bin')?.body).toBe(OVER);
    });
  });
});

describe('[SPEC:RQC-10] a server that stops answering ranges after the probe', () => {
  it('[SPEC:RQC-10] a first block answered with 200 skips the file, removes the temporary file and sends no whole-body request', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });
    const real = w.client.getRange.getMockImplementation();
    if (!real) throw new Error('getRange has no implementation');
    // The probe is answered with ranges; from the first block of the file on, the server ignores the Range header.
    w.client.getRange.mockImplementation(async (path, start, endInclusive, etag) => {
      if (path === 'big.bin') w.setServerMode('ignore-range');
      return real(path, start, endInclusive, etag);
    });

    await w.manual();

    expect(requestsOf(w, 'RANGE').map(r => `${r.path} ${r.range}`)).toEqual([`${PROBE_PATH} bytes=0-1`, 'big.bin bytes=0-1047']);
    expect(requestsOf(w, 'GET')).toEqual([]);
    expect(w.vault.has('big.bin')).toBe(false);
    expect(w.stateDB.getFile('big.bin')).toBeUndefined();
    expect(w.stagingLeft()).toEqual([]);
    const summary = w.engine.getLastSessionSummary();
    expect(summary).toMatchObject({ errorCount: 0, downloadedCount: 0, retriedFiles: [] });
    expect(summary?.errors).toEqual([]);
    expect(retryQueueOf(w)).toEqual([]);
    expect(skipLines(w)).toEqual([skipLine('download', 3000, 'no-partial-response', 'big.bin')]);
  });
});

describe('[SPEC:RQC-11] a manual sync shows one notice for the files it could not transfer in parts', () => {
  describe.each(CAUSE_TABLE)('%s', (_name, cause) => {
    it('[SPEC:RQC-11] shows one notice with the singular text for 8 seconds, after the sync result, and logs the total', async () => {
      const ceilingNoticesAtComplete: number[] = [];
      const statusBar = recordingStatusBar(() => { ceilingNoticesAtComplete.push(ceilingNotices().length); });
      const w = await buildCauseWorld(cause, 'a new file', { statusBar });

      await w.manual();

      expect(ceilingNotices()).toEqual([{ message: NOTICE_ONE, timeout: OVERSIZE_SKIP_NOTICE_MS }]);
      expect(OVERSIZE_SKIP_NOTICE_MS).toBe(8000);
      // Not yet visible when the result was shown: the notice comes after it.
      expect(ceilingNoticesAtComplete).toEqual([0]);
      expect(sessionLines(w)).toEqual([sessionLine(1, 'manual')]);
      // The size-limit tally is a different one: nothing was skipped over "Maximum file size".
      expect(sizeSessionLines(w)).toEqual([]);
    });
  });

  it('[SPEC:RQC-11] two skipped files are counted by distinct path and shown with the plural text', async () => {
    const w = await buildRangedWorld({ remote: [['down/a.bin', OVER], ['down/b.bin', OVER]], serverMode: 'ignore-range' });

    await w.manual();

    expect(ceilingNotices()).toEqual([{ message: NOTICE_TWO, timeout: OVERSIZE_SKIP_NOTICE_MS }]);
    expect([...(w.engine.getLastSessionSummary()?.ceilingSkippedPaths ?? [])].sort()).toEqual(['down/a.bin', 'down/b.bin']);
    expect(skipLines(w).sort()).toEqual([
      skipLine('download', 3000, 'no-partial-response', 'down/a.bin'),
      skipLine('download', 3000, 'no-partial-response', 'down/b.bin'),
    ]);
    expect(sessionLines(w)).toEqual([sessionLine(2, 'manual')]);
  });

  it('[SPEC:RQC-11] every sync counts from zero: the same skipped file shows the singular notice again, not a growing count', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]], serverMode: 'ignore-range' });

    await w.manual();
    await w.manual();

    expect(ceilingNotices().map(n => n.message)).toEqual([NOTICE_ONE, NOTICE_ONE]);
    expect(sessionLines(w)).toEqual([sessionLine(1, 'manual'), sessionLine(1, 'manual')]);
  });

  it('[SPEC:RQC-11] a sync without a ceiling skip shows no ceiling notice and writes no request-limit line', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]] });

    await w.manual();

    expect(w.vault.get('big.bin')?.body).toBe(OVER);
    expect(ceilingNotices()).toEqual([]);
    expect(logLines(w, 'request-limit:')).toEqual([]);
  });

  it('[SPEC:RQC-11] shows the size-limit notice first and the ceiling notice after it, each with its own count', async () => {
    // huge.bin is over "Maximum file size" (a size-limit skip); mid.bin is under it but over the ceiling.
    const w = await buildRangedWorld({
      remote: [['huge.bin', OVER], ['mid.bin', MID]], serverMode: 'ignore-range', settings: { maxFileSizeMB: FILE_LIMIT_MB },
    });

    await w.manual();

    expect(skipNotices()).toEqual([oversizeSkipNoticeText(1, FILE_LIMIT_MB), NOTICE_ONE]);
    const summary = w.engine.getLastSessionSummary();
    expect([...(summary?.oversizeSkippedPaths ?? [])]).toEqual(['huge.bin']);
    expect([...(summary?.ceilingSkippedPaths ?? [])]).toEqual(['mid.bin']);
    // The size limit is decided first: the file over it never reaches the ceiling.
    expect(requestsOf(w, 'RANGE', 'huge.bin')).toEqual([]);
    expect(requestsOf(w, 'GET')).toEqual([]);
    expect(skipLines(w)).toEqual([skipLine('download', 1500, 'no-partial-response', 'mid.bin')]);
    expect(sizeSessionLines(w)).toEqual(['size-limit: session total=1 trigger=manual notice=shown']);
    expect(sessionLines(w)).toEqual([sessionLine(1, 'manual')]);
  });

  describe.each(['initial', 'incremental'] as const)('%s sync', (syncPath) => {
    it('[SPEC:RQC-11] counts an upload and a download together, apart from the size-limit skip, in one notice', async () => {
      // Without Nextcloud chunked upload (no account DAV), a local file over the ceiling cannot be sent in parts.
      const tracked = syncPath === 'incremental';
      const w = await buildRangedWorld({
        vault: [['up.bin', MID], ['limit-up.bin', OVER], ...(tracked ? [['seed.md', 'seed'] as [string, string]] : [])],
        remote: [['down.bin', MID], ...(tracked ? [['seed.md', 'seed'] as [string, string]] : [])],
        state: tracked ? [{ path: 'seed.md', body: 'seed' }] : [],
        serverMode: 'ignore-range', hasAccountDav: false, settings: { maxFileSizeMB: FILE_LIMIT_MB },
      });

      await w.manual();

      const summary = w.engine.getLastSessionSummary();
      expect([...(summary?.ceilingSkippedPaths ?? [])].sort()).toEqual(['down.bin', 'up.bin']);
      expect([...(summary?.oversizeSkippedPaths ?? [])]).toEqual(['limit-up.bin']);
      expect(summary).toMatchObject({ errorCount: 0, uploadedCount: 0, downloadedCount: 0, retriedFiles: [] });
      expect(skipLines(w).sort()).toEqual([
        skipLine('download', 1500, 'no-partial-response', 'down.bin'),
        skipLine('upload', 1500, 'chunked-upload-unavailable', 'up.bin'),
      ]);
      expect(skipNotices()).toEqual([oversizeSkipNoticeText(1, FILE_LIMIT_MB), NOTICE_TWO]);
      expect(sizeSessionLines(w)).toEqual(['size-limit: session total=1 trigger=manual notice=shown']);
      expect(sessionLines(w)).toEqual([sessionLine(2, 'manual')]);
      // The local file over the ceiling is neither sent whole nor in chunks, and stays as it was.
      expect(requestsOf(w, 'PUT', 'up.bin')).toEqual([]);
      expect(requestsOf(w, 'CHUNK', 'up.bin')).toEqual([]);
      expect(w.remote.has('up.bin')).toBe(false);
      expect(w.vault.get('up.bin')?.body).toBe(MID);
      expect(w.stateDB.getFile('up.bin')).toBeUndefined();
      expect(retryQueueOf(w)).toEqual([]);
    });
  });

  it('[SPEC:RQC-11] Mirror from remote ends with the same notice for a file it could not write in ranges', async () => {
    // The probe file is tracked so the probe has a candidate even though Mirror does not list for a sync.
    const w = await buildRangedWorld({
      vault: [['big.bin', 'stale local content']], remote: [['big.bin', OVER]], state: [{ path: PROBE_PATH, body: PROBE_BODY }],
      serverMode: 'ignore-range',
    });

    const plan = await w.engine.planRemoteMirror();
    expect(plan.ok).toBe(true);
    const result = await w.engine.applyRemoteMirror(plan);

    expect(result.errors).toEqual([]);
    expect(w.vault.get('big.bin')?.body).toBe('stale local content');
    expect(requestsOf(w, 'GET')).toEqual([]);
    expect(w.stagingLeft()).toEqual([]);
    expect(skipLines(w)).toEqual([skipLine('download', 3000, 'no-partial-response', 'big.bin')]);
    expect(ceilingNotices()).toEqual([{ message: NOTICE_ONE, timeout: OVERSIZE_SKIP_NOTICE_MS }]);
    expect(sessionLines(w)).toEqual([sessionLine(1, 'manual')]);
  });
});

describe('[SPEC:RQC-12] an automatic sync only logs the files it could not transfer in parts', () => {
  describe.each(CAUSE_TABLE)('%s', (_name, cause) => {
    it('[SPEC:RQC-12] shows no notice, logs the skipped path once and the session total once', async () => {
      const w = await buildCauseWorld(cause, 'a new file');

      await w.automatic();

      expect(ceilingNotices()).toEqual([]);
      expect(skipNotices()).toEqual([]);
      expect(skipLines(w)).toEqual([skipLine('download', 3000, cause.reason, 'big.bin')]);
      expect(sessionLines(w)).toEqual([sessionLine(1, 'automatic')]);
      expect(w.engine.getLastSessionSummary()).toMatchObject({ errorCount: 0, retriedFiles: [] });
    });
  });

  it('[SPEC:RQC-12] logs one skip line per path and one session total for all of them', async () => {
    const w = await buildRangedWorld({
      remote: [['down/a.bin', OVER], ['down/b.bin', OVER], ['down/c.bin', OVER]], serverMode: 'ignore-range',
    });

    await w.automatic();

    expect(ceilingNotices()).toEqual([]);
    expect(skipLines(w).sort()).toEqual(
      ['down/a.bin', 'down/b.bin', 'down/c.bin'].map(p => skipLine('download', 3000, 'no-partial-response', p)),
    );
    expect(sessionLines(w)).toEqual([sessionLine(3, 'automatic')]);
  });

  it('[SPEC:RQC-12] each automatic sync logs its own skip and total, and none shows a notice', async () => {
    const w = await buildRangedWorld({ remote: [['big.bin', OVER]], serverMode: 'ignore-range' });

    await w.automatic();
    await w.automatic();

    expect(ceilingNotices()).toEqual([]);
    expect(skipLines(w)).toHaveLength(2);
    expect(sessionLines(w)).toEqual([sessionLine(1, 'automatic'), sessionLine(1, 'automatic')]);
  });

  describe.each(['manual', 'automatic'] as const)('%s sync', (trigger) => {
    it('[SPEC:RQC-12] the skipped file is not news: the result and status arguments match a sync without it', async () => {
      async function runWith(withSkippedFile: boolean) {
        const statusBar = recordingStatusBar();
        const remote: Array<[string, string]> = [['down.md', 'remote only note']];
        if (withSkippedFile) remote.push(['big.bin', OVER]);
        const w = await buildRangedWorld({
          vault: [['up.md', 'local only note']], remote, serverMode: 'ignore-range', engineOptions: { statusBar },
        });
        await (trigger === 'manual' ? w.manual() : w.automatic());
        return { w, statusBar };
      }

      const withSkip = await runWith(true);
      const without = await runWith(false);

      expect(withSkip.w.engine.getLastSessionSummary()?.ceilingSkippedPaths.size).toBe(1);
      expect(without.w.engine.getLastSessionSummary()?.ceilingSkippedPaths.size).toBe(0);
      // Uploaded 1, downloaded 1, conflicts 0, errors 0: the skipped file is counted nowhere in the result.
      expect(without.statusBar.setSyncComplete.mock.calls).toEqual([[1, 1, 0, 0]]);
      expect(withSkip.statusBar.setSyncComplete.mock.calls).toEqual(without.statusBar.setSyncComplete.mock.calls);
      expect(withSkip.statusBar.setStatus.mock.calls).toEqual(without.statusBar.setStatus.mock.calls);
    });
  });
});

// The root-ETag short circuit (docs/spec.md §8a.5) rebuilds the remote listing from the state while the vault root ETag
// matches the one stored by the last real scan. A skipped file is absent from the state (or stale in it) although the server
// did not change, so a sync with a ceiling skip must not leave the ETag armed: the next sync has to list the file again.
// The layer-a fake server answers no root ETag at all (null), which never matches, so these tests give it a constant one.
describe('[SPEC:RQC-10] a ceiling skip keeps the root-ETag short circuit off', () => {
  const ROOT_ETAG = '"root-1"';
  const TRIGGERS_UNDER_TEST: Trigger[] = ['manual', 'automatic'];

  /** `probe.md` is tracked, so the engine takes the incremental path, the one that stores and checks the root ETag. */
  async function buildEtagWorld(shape: Shape, serverMode: RangedWorldInput['serverMode']): Promise<RangedWorld> {
    const input = shapeInput(shape);
    const w = await buildRangedWorld({
      ...input,
      state: [...(input.state ?? []), { path: PROBE_PATH, body: PROBE_BODY }],
      serverMode,
    });
    w.client.getRootEtag.mockImplementation(async () => ROOT_ETAG);
    return w;
  }

  const sync = (w: RangedWorld, trigger: Trigger): Promise<void> => (trigger === 'manual' ? w.manual() : w.automatic());
  const rootEtagLines = (lines: string[], marker: string): string[] => lines.filter(l => l.includes(marker));
  const REAL_SCAN = 'REAL full scan';
  const SHORT_CIRCUIT = 'SHORT-CIRCUIT';

  it('[SPEC:RQC-10] control: a sync that skips nothing stores the root ETag of its real scan', async () => {
    const w = await buildRangedWorld({ state: [{ path: PROBE_PATH, body: PROBE_BODY }] });
    w.client.getRootEtag.mockImplementation(async () => ROOT_ETAG);

    await w.manual();

    expect(w.engine.getLastSessionSummary()?.ceilingSkippedPaths.size).toBe(0);
    expect(rootEtagLines(w.logs, REAL_SCAN)).toHaveLength(1);
    expect(w.stateDB.getRemoteRootEtag()).toBe(ROOT_ETAG);
  });

  describe.each(SHAPES)('%s over the ceiling', (shape) => {
    describe.each(TRIGGERS_UNDER_TEST)('%s sync', (trigger) => {
      it('[SPEC:RQC-10] the stored root ETag is null after the sync that skipped the file', async () => {
        const w = await buildEtagWorld(shape, 'ignore-range');

        await sync(w, trigger);

        expect([...(w.engine.getLastSessionSummary()?.ceilingSkippedPaths ?? [])]).toEqual(['big.bin']);
        expect(w.client.getRootEtag).toHaveBeenCalledTimes(1);
        expect(rootEtagLines(w.logs, REAL_SCAN)).toHaveLength(1);
        expect(w.stateDB.getRemoteRootEtag()).toBeNull();
      });

      it('[SPEC:RQC-10] once the server answers ranges the next sync lists again, the file arrives and the state converges, and the sync after is short-circuited with no write', async () => {
        const w = await buildEtagWorld(shape, 'ignore-range');
        await sync(w, trigger);
        expect(requestsOf(w, 'RANGE', 'big.bin')).toEqual([]);
        w.setServerMode('ranges');
        const logsBefore = w.logs.length;

        await sync(w, trigger);

        // The ETag did not change on the server, yet the listing was real, not rebuilt from the state.
        const second = w.logs.slice(logsBefore);
        expect(rootEtagLines(second, REAL_SCAN)).toHaveLength(1);
        expect(rootEtagLines(second, SHORT_CIRCUIT)).toEqual([]);
        expect(requestsOf(w, 'RANGE', 'big.bin').map(r => r.range)).toEqual(OVER_RANGES);
        expect(requestsOf(w, 'GET')).toEqual([]);
        const overHash = await hashOf(OVER);
        expect(w.vault.get('big.bin')?.body).toBe(OVER);
        expect(w.stateDB.getFile('big.bin')).toMatchObject({
          path: 'big.bin', localHash: overHash, remoteId: overHash, idType: 'sha256', size: 3000, isConflicted: false,
        });
        expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 1, errorCount: 0, retriedFiles: [] });
        expect(w.engine.getLastSessionSummary()?.ceilingSkippedPaths.size).toBe(0);
        expect(w.stagingLeft()).toEqual([]);
        // The converged real scan armed the short circuit again.
        expect(w.stateDB.getRemoteRootEtag()).toBe(ROOT_ETAG);

        // Converged: the sync after is short-circuited, writes nothing and keeps the stored root ETag.
        const requestsAfterHeal = w.requests.length;
        const stagingsAfterHeal = w.localAdapter.beginStaging.mock.calls.length;
        const logsAfterHeal = w.logs.length;
        await sync(w, trigger);

        const third = w.logs.slice(logsAfterHeal);
        expect(rootEtagLines(third, SHORT_CIRCUIT)).toHaveLength(1);
        expect(rootEtagLines(third, REAL_SCAN)).toEqual([]);
        expect(w.requests).toHaveLength(requestsAfterHeal);
        expect(w.localAdapter.beginStaging.mock.calls).toHaveLength(stagingsAfterHeal);
        expect(w.localAdapter.atomicWriteBinary).not.toHaveBeenCalled();
        expect(w.engine.getLastSessionSummary()).toMatchObject({ downloadedCount: 0, uploadedCount: 0, errorCount: 0 });
        expect(w.vault.get('big.bin')?.body).toBe(OVER);
        expect(w.stateDB.getRemoteRootEtag()).toBe(ROOT_ETAG);
        expect(skipLines(w)).toHaveLength(1);
      });
    });
  });
});
