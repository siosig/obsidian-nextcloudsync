// Engine-level tests for the crash guard (docs/spec.md §9.4c): a file over the request ceiling is marked in a state file
// before it is processed and unmarked when the processing ends; a version that stopped the app twice is left out of the
// sync at every guarded site until it changes. Runs the real SyncEngine over the shared in-memory vault and range-capable
// fake server, with a real CrashGuard on an in-memory adapter that the tests read and write like the disk.
//
// A "stop" of the app is simulated by taking the state file's text while a transfer is in flight: that is what the disk
// holds when the process dies at that moment. The next "launch" starts a new CrashGuard from that text.
import type { DataAdapter } from 'obsidian';
import { describe, it, expect, beforeEach, type Mock } from '../../testkit';
import {
  OVERSIZE_SKIP_NOTICE_MS, ceilingSkipNoticeText, oversizeSkipNoticeText,
} from '../../../src/sync/session/OversizeSkipNotifier';
import { CrashGuard, crashEntryFor } from '../../../src/sync/session/CrashGuard';
import type { CrashEntry, CrashRecord } from '../../../src/types';
import {
  AT, CEILING_MB, OVER, PLUGIN_DIR, PROBE_BODY, PROBE_PATH, buildRangedWorld,
} from '../support/rangedWorld';
import type { RangedWorld, RangedWorldInput, RecordedRequest, StateSeed } from '../support/rangedWorld';
import { Notice } from '../support/obsidian';

const enc = new TextEncoder();
const byteLength = (s: string): number => enc.encode(s).length;

/** The crash guard's file for the device the test world uses ('dev1'). */
const STATE_PATH = `${PLUGIN_DIR}/crash-guard-dev1.json`;

/** The file every site test is about: 3000 bytes over a ceiling of 1048. */
const P = 'big/file.bin';
/** The same size and another content, so that a remote or local change is a change of the version. */
const OVER_2 = 'q'.repeat(3000);
/** A small body for the tracked files whose base is "before the change". */
const OLD = 'base';
const SMALL = 'x'.repeat(100);

const PROBE_SEED: StateSeed = { path: PROBE_PATH, body: PROBE_BODY };
const TRACKED: StateSeed = { path: P, body: OLD };
const TRACKED_OVER: StateSeed = { path: P, body: OVER };

// The notices of §9.4c; the ceiling is 0.001 MB in these tests.
const QUARANTINE_ONE = '⚠️ Skipped 1 file: the app stopped during its previous transfer. It will be tried again when the file changes.';
const QUARANTINE_TWO = '⚠️ Skipped 2 files: the app stopped during their previous transfer. They will be tried again when the files change.';
const SKIP_NOTICE_PREFIX = '⚠️ Skipped ';

// Obsidian's Notice mock accumulates across tests; every case starts from an empty list.
beforeEach(() => {
  (globalThis as { navigator?: unknown }).navigator ??= {};
  Notice.instances.length = 0;
});

// ---------------------------------------------------------------------------------------------------------------------
// The state file on an in-memory "disk"
// ---------------------------------------------------------------------------------------------------------------------

interface MemoryVault {
  files: Map<string, string>;
  /** One entry per successful write. */
  writes: string[];
  /** While set, every write throws an Error with this message. */
  failWritesWith: string | null;
  adapter: Pick<DataAdapter, 'read' | 'write' | 'exists' | 'remove'>;
}

function newMemoryVault(): MemoryVault {
  const files = new Map<string, string>();
  const mem: MemoryVault = {
    files,
    writes: [],
    failWritesWith: null,
    adapter: {
      read: async (path: string): Promise<string> => {
        const text = files.get(path);
        if (text === undefined) throw new Error(`ENOENT: ${path}`);
        return text;
      },
      write: async (path: string, data: string): Promise<void> => {
        if (mem.failWritesWith !== null) throw new Error(mem.failWritesWith);
        files.set(path, data);
        mem.writes.push(path);
      },
      exists: async (path: string): Promise<boolean> => files.has(path),
      remove: async (path: string): Promise<void> => { files.delete(path); },
    },
  };
  return mem;
}

/** The persisted shape of the state file (version 1). */
interface StateFile { version: number; inFlight: CrashEntry | null; crashes: CrashRecord[] }

const EMPTY_STATE: StateFile = { version: 1, inFlight: null, crashes: [] };

const stateOf = (mem: MemoryVault): StateFile | null => {
  const text = mem.files.get(STATE_PATH);
  return text === undefined ? null : JSON.parse(text) as StateFile;
};
const inFlightOf = (mem: MemoryVault): CrashEntry | null => stateOf(mem)?.inFlight ?? null;

/** One launch of the plugin: a guard on its own disk, the logs it wrote, and the staging files it cleaned. */
interface GuardKit { guard: CrashGuard; mem: MemoryVault; guardLogs: string[]; removedStaging: string[] }

/** `stateText` is what the disk holds at launch (a leftover of the previous launch); `load()` is the caller's to call. */
function newGuardKit(stateText?: string): GuardKit {
  const mem = newMemoryVault();
  if (stateText !== undefined) mem.files.set(STATE_PATH, stateText);
  const guardLogs: string[] = [];
  const removedStaging: string[] = [];
  const guard = new CrashGuard({
    adapter: mem.adapter,
    pluginDir: PLUGIN_DIR,
    deviceId: 'dev1',
    removeStagingFor: async (path: string): Promise<void> => { removedStaging.push(path); },
    logger: { log: async (message: string): Promise<void> => { guardLogs.push(message); } },
  });
  return { guard, mem, guardLogs, removedStaging };
}

// ---------------------------------------------------------------------------------------------------------------------
// The world, and what the fake server and the vault were asked while a file was marked
// ---------------------------------------------------------------------------------------------------------------------

/** What the engine asked of the server (or read from the vault), and which file the state file named at that moment. */
interface Observed {
  call: 'getRange' | 'downloadFile' | 'uploadFile' | 'uploadChunked' | 'deleteFile' | 'readBinary';
  path: string;
  inFlight: CrashEntry | null;
}

interface Run extends GuardKit { w: RangedWorld; seen: Observed[] }

/** Wraps a mock so that each call is recorded with the state file's `inFlight` at that moment; the behaviour is kept. */
function observe(w: RangedWorld, mem: MemoryVault): Observed[] {
  const seen: Observed[] = [];
  const hook = (call: Observed['call'], mock: Mock): void => {
    const real = mock.getMockImplementation() as ((...args: unknown[]) => unknown) | undefined;
    if (!real) throw new Error(`${call} has no implementation to keep`);
    mock.mockImplementation((...args: unknown[]) => {
      seen.push({ call, path: String(args[0]), inFlight: inFlightOf(mem) });
      return real(...args);
    });
  };
  hook('getRange', w.client.getRange);
  hook('downloadFile', w.client.downloadFile);
  hook('uploadFile', w.client.uploadFile);
  hook('uploadChunked', w.client.uploadChunked);
  hook('deleteFile', w.client.deleteFile);
  hook('readBinary', w.localAdapter.readBinary);
  return seen;
}

/**
 * The ranged world with a real guard on `kit`. Account DAV is on, so that a file over the ceiling can be uploaded in
 * chunks; without it the upload is skipped as unsupported and never reaches the guarded work.
 */
async function build(input: RangedWorldInput = {}, kit: GuardKit = newGuardKit()): Promise<Run> {
  const w = await buildRangedWorld({
    hasAccountDav: true, ...input, engineOptions: { crashGuard: kit.guard, ...input.engineOptions },
  });
  return { ...kit, w, seen: observe(w, kit.mem) };
}

interface Sides { remote: boolean; local: boolean }
const REMOTE_ONLY: Sides = { remote: true, local: false };
const LOCAL_ONLY: Sides = { remote: false, local: true };
const BOTH: Sides = { remote: true, local: true };

/**
 * The entry the engine builds for `path` in the world's current state. It is derived with the real `crashEntryFor` from
 * what the fake server and the vault hold, so the version string is never typed by hand.
 */
async function entryOf(w: RangedWorld, path: string, sides: Sides): Promise<CrashEntry> {
  const info = sides.remote ? await w.client.statFile(path) : null;
  const file = sides.local ? w.vault.get(path) : undefined;
  const entry: CrashEntry | null = crashEntryFor(
    path,
    info ? { etag: info.etag, size: info.size } : null,
    file ? { size: byteLength(file.body), mtime: file.mtime } : null,
    w.settings.maxRequestSizeMB,
  );
  if (!entry) throw new Error(`no crash entry for ${path}: no known side is over the ceiling`);
  return entry;
}

/** A disk that already holds `count` stops of each entry (as if the app had stopped that often), loaded like at launch. */
async function seedCrash(run: Run, entries: CrashEntry[], count: number): Promise<void> {
  const file: StateFile = { version: 1, inFlight: null, crashes: entries.map((e) => ({ ...e, count })) };
  run.mem.files.set(STATE_PATH, JSON.stringify(file));
  await run.guard.load();
}

const requestsFor = (w: RangedWorld, path: string): RecordedRequest[] => w.requests.filter((q) => q.path === path);
const uploadsFor = (w: RangedWorld, path: string): RecordedRequest[] => requestsFor(w, path).filter((q) => q.kind === 'PUT' || q.kind === 'CHUNK');
/** Everything the engine asked the server about `path`, reads of the local file left out. */
const transfersOf = (r: Run, path: string): Observed[] => r.seen.filter((c) => c.path === path && c.call !== 'readBinary');
const readsOf = (r: Run, path: string): Observed[] => r.seen.filter((c) => c.path === path && c.call === 'readBinary');

const logLines = (w: RangedWorld, prefix: string): string[] => w.logs.filter((l) => l.startsWith(prefix));
const skipLineOf = (entry: CrashEntry): string => `crash-guard: skipped ${entry.direction} (${entry.version}) → ${entry.path}`;

/** Every "Skipped N file(s) ..." notice (size limit, request ceiling, crash guard), in the order they were shown. */
const skipNotices = (): Array<{ message: string; timeout: number | undefined }> =>
  Notice.instances.filter((n) => n.message.startsWith(SKIP_NOTICE_PREFIX)).map((n) => ({ message: n.message, timeout: n.timeout }));

const retryQueueOf = (w: RangedWorld): string[] => (w.engine as unknown as { retryQueue: string[] }).retryQueue;
const errorCountOf = (w: RangedWorld): number => w.engine.getLastSessionSummary()?.errorCount ?? 0;

/** A deep copy that compares by value later; `undefined` (no such file or no such state) is left out. */
const snapshot = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));
const trackedOf = (w: RangedWorld, path: string): unknown =>
  snapshot({ vault: w.vault.get(path), remote: w.remote.get(path), state: w.stateDB.getFile(path) });

const tick = (): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

/** Resolves when `promise` does, or after `ms` milliseconds: a test that waits on the engine never hangs on a broken one. */
function settleOrTimeout(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    void promise.then(() => { clearTimeout(timer); resolve(); });
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Each block request waits one macrotask, so that two transfers that run together interleave their blocks. */
function slowBlocks(w: RangedWorld): void {
  const real = w.client.getRange.getMockImplementation();
  if (!real) throw new Error('getRange has no implementation to keep');
  w.client.getRange.mockImplementation(async (path, start, endInclusive, etag) => {
    await tick();
    return real(path, start, endInclusive, etag);
  });
}

/** The listing no longer shows `path`, while a request for the file itself still finds it (issue #46). */
const hideFromListing = (path: string) => (w: RangedWorld): void => {
  const real = w.client.getFiles.getMockImplementation();
  if (!real) throw new Error('getFiles has no implementation to keep');
  w.client.getFiles.mockImplementation(async () => (await real()).filter((f) => f.path !== path));
};

// The layer-a fake server answers no root ETag (null), which never matches; these tests give it a constant one, so that the
// short circuit of docs/spec.md §8a.5 can match whenever the engine left it armed.
const ROOT_ETAG = '"root-1"';
const REAL_SCAN = 'REAL full scan';
const SHORT_CIRCUIT = 'SHORT-CIRCUIT';
const armableRootEtag = (w: RangedWorld): void => { w.client.getRootEtag.mockImplementation(async () => ROOT_ETAG); };
const scanLines = (w: RangedWorld, marker: string): string[] => w.logs.filter((l) => l.includes(marker));

// ---------------------------------------------------------------------------------------------------------------------
// The guarded sites (contracts: positions A to G)
// ---------------------------------------------------------------------------------------------------------------------

function expectDownloaded(r: Run, body: string): void {
  expect(r.w.vault.get(P)?.body).toBe(body);
  expect(r.w.stateDB.getFile(P)).toBeDefined();
  expect(requestsFor(r.w, P).some((q) => q.kind === 'RANGE')).toBe(true);
}

function expectUploaded(r: Run): void {
  expect(uploadsFor(r.w, P).length).toBeGreaterThan(0);
  expect(r.w.remote.get(P)?.body).toBe(OVER);
  expect(r.w.stateDB.getFile(P)).toBeDefined();
}

function expectDeleted(r: Run): void {
  expect(r.seen.some((c) => c.call === 'deleteFile' && c.path === P)).toBe(true);
  expect(r.w.stateDB.getFile(P)).toBeUndefined();
}

/** A conflict decided for the remote: the remote body is fetched (whole or by ranges) and replaces the local one. */
function expectOverwrittenByRemote(r: Run, body: string): void {
  expect(requestsFor(r.w, P).length).toBeGreaterThan(0);
  expect(r.w.vault.get(P)?.body).toBe(body);
}

interface Site {
  name: string;
  input: RangedWorldInput;
  /** Which sides the engine hands to `crashEntryFor` at this site. */
  sides: Sides;
  /** Runs on the built world, before the entry is derived and the sync runs. */
  prepare?: (w: RangedWorld) => void;
  /** Defaults to "Sync now". */
  sync?: (w: RangedWorld) => Promise<void>;
  /** A full sync keeps a session summary; a single-file operation does not. */
  summaryVisible: boolean;
  /** The local file is read only inside the guarded work at this site, so a left-out version is never read at all. */
  neverRead: boolean;
  /** What a processed (not left-out) file leaves behind. */
  expectProcessed: (r: Run) => void;
}

const watchSync = async (w: RangedWorld): Promise<void> => {
  await w.engine.syncSingleFile(P);
  await w.stateDB.flush();
};
const watchDelete = async (w: RangedWorld): Promise<void> => {
  await w.engine.deleteSingleFile(P);
  await w.stateDB.flush();
};

const SITES: Site[] = [
  {
    name: '(A) an incremental sync downloads a new remote file',
    input: { remote: [[P, OVER]], state: [PROBE_SEED] },
    sides: REMOTE_ONLY, summaryVisible: true, neverRead: false,
    expectProcessed: (r) => expectDownloaded(r, OVER),
  },
  {
    name: '(A) an incremental sync downloads the update of a tracked file',
    input: { vault: [[P, OLD]], remote: [[P, OVER]], state: [PROBE_SEED, TRACKED] },
    sides: BOTH, summaryVisible: true, neverRead: false,
    expectProcessed: (r) => expectDownloaded(r, OVER),
  },
  {
    name: '(A) an incremental sync uploads the local edit of a tracked file',
    input: { vault: [[P, OVER]], remote: [[P, OLD]], state: [PROBE_SEED, TRACKED] },
    sides: BOTH, summaryVisible: true, neverRead: true,
    expectProcessed: expectUploaded,
  },
  {
    name: '(A) an incremental sync resolves a conflict',
    input: {
      vault: [[P, OVER]], remote: [[P, OVER_2]], state: [PROBE_SEED, TRACKED], settings: { otherFileStrategy: 'remote-win' },
    },
    sides: BOTH, summaryVisible: true, neverRead: false,
    expectProcessed: (r) => expectOverwrittenByRemote(r, OVER_2),
  },
  {
    name: '(A) an incremental sync propagates a local deletion',
    input: { remote: [[P, OVER]], state: [PROBE_SEED, TRACKED_OVER] },
    sides: REMOTE_ONLY, summaryVisible: true, neverRead: false,
    expectProcessed: expectDeleted,
  },
  {
    name: '(B) an incremental sync uploads a new local file',
    input: { vault: [[P, OVER]], state: [PROBE_SEED] },
    sides: LOCAL_ONLY, summaryVisible: true, neverRead: true,
    expectProcessed: expectUploaded,
  },
  {
    name: '(C) a sync propagates the deletion of a file the listing lost',
    input: { remote: [[P, OVER]], state: [PROBE_SEED, TRACKED_OVER] },
    prepare: hideFromListing(P),
    sides: REMOTE_ONLY, summaryVisible: true, neverRead: false,
    expectProcessed: expectDeleted,
  },
  {
    name: '(C) the watcher propagates the deletion of a file',
    input: { remote: [[P, OVER]], state: [PROBE_SEED, TRACKED_OVER] },
    sync: watchDelete,
    sides: REMOTE_ONLY, summaryVisible: false, neverRead: false,
    expectProcessed: expectDeleted,
  },
  {
    name: '(D) the first sync uploads a new local file',
    input: { vault: [[P, OVER]] },
    sides: LOCAL_ONLY, summaryVisible: true, neverRead: true,
    expectProcessed: expectUploaded,
  },
  {
    name: '(E) the first sync downloads a new remote file',
    input: { remote: [[P, OVER]] },
    sides: REMOTE_ONLY, summaryVisible: true, neverRead: false,
    expectProcessed: (r) => expectDownloaded(r, OVER),
  },
  {
    name: '(F) the first sync resolves a conflict',
    input: { vault: [[P, OVER]], remote: [[P, OVER_2]], settings: { otherFileStrategy: 'remote-win' } },
    sides: BOTH, summaryVisible: true, neverRead: false,
    expectProcessed: (r) => expectOverwrittenByRemote(r, OVER_2),
  },
  {
    name: '(G) the watcher syncs an edit of a file the remote has',
    input: { vault: [[P, OVER]], remote: [[P, OLD]], state: [PROBE_SEED, TRACKED] },
    sync: watchSync,
    sides: BOTH, summaryVisible: false, neverRead: true,
    expectProcessed: expectUploaded,
  },
  {
    name: '(G) the watcher syncs an edit of a file the remote lacks',
    input: { vault: [[P, OVER]] },
    sync: watchSync,
    sides: LOCAL_ONLY, summaryVisible: false, neverRead: true,
    expectProcessed: expectUploaded,
  },
];

const runSync = (site: Site, w: RangedWorld): Promise<void> => (site.sync ?? ((world: RangedWorld) => world.manual()))(w);

describe.each(SITES.map((s): [string, Site] => [s.name, s]))('[SPEC:CGD-5] %s', (_name, site) => {
  it('[SPEC:CGD-5] leaves out a version that stopped the app twice: no request, nothing changed, not an error', async () => {
    const r = await build(site.input);
    site.prepare?.(r.w);
    const entry = await entryOf(r.w, P, site.sides);
    await seedCrash(r, [entry], 2);
    const before = trackedOf(r.w, P);

    await runSync(site, r.w);

    expect(transfersOf(r, P)).toEqual([]);
    expect(requestsFor(r.w, P)).toEqual([]);
    if (site.neverRead) expect(readsOf(r, P)).toEqual([]);
    // Local file, remote file, state, retry queue: all as before.
    expect(trackedOf(r.w, P)).toEqual(before);
    expect(retryQueueOf(r.w)).toEqual([]);
    // One log line per skip, and the guard keeps the count of two as it was.
    expect(logLines(r.w, 'crash-guard: skipped ')).toEqual([skipLineOf(entry)]);
    expect(r.guardLogs).toContain(`crash-guard: skipped ${P} (stopped twice while processing this version)`);
    expect(stateOf(r.mem)).toEqual({ version: 1, inFlight: null, crashes: [{ ...entry, count: 2 }] });
    if (site.summaryVisible) {
      const summary = r.w.engine.getLastSessionSummary();
      expect([...(summary?.quarantinedPaths ?? [])]).toEqual([P]);
      expect(summary?.errorCount).toBe(0);
    } else {
      expect(logLines(r.w, 'watch: FAILED ')).toEqual([]);
    }
  });

  it('[SPEC:CGD-5] [SPEC:CGD-1] processes a version that stopped the app once, with the file marked, and forgets the stop', async () => {
    const r = await build(site.input);
    site.prepare?.(r.w);
    const entry = await entryOf(r.w, P, site.sides);
    await seedCrash(r, [entry], 1);

    await runSync(site, r.w);

    // Every request about the file went out while the state file named it.
    const asked = transfersOf(r, P);
    expect(asked.length).toBeGreaterThan(0);
    for (const call of asked) expect(call.inFlight).toEqual(entry);
    site.expectProcessed(r);
    expect(logLines(r.w, 'crash-guard: skipped ')).toEqual([]);
    // The run ended without an exception: the stop is forgotten and nothing is in flight.
    expect(stateOf(r.mem)).toEqual(EMPTY_STATE);
  });
});

describe('[SPEC:CGD-5] the read that looks for a rename is marked too', () => {
  it('[SPEC:CGD-5] reads a new local file only while it is marked, also when its upload failed (B and B2)', async () => {
    const r = await build({ vault: [[P, OVER]], state: [PROBE_SEED] });
    const entry = await entryOf(r.w, P, LOCAL_ONLY);
    const fail = async (): Promise<void> => { throw new Error('upload failed'); };
    r.w.client.uploadFile.mockImplementation(fail);
    r.w.client.uploadChunked.mockImplementation(fail);

    await r.w.manual();

    // The upload worker reads the file once; the rename detection reads it again because the file has no state yet.
    const reads = readsOf(r, P);
    expect(reads.length).toBeGreaterThanOrEqual(2);
    for (const read of reads) expect(read.inFlight).toEqual(entry);
    expect(errorCountOf(r.w)).toBe(1);
    expect(stateOf(r.mem)).toEqual(EMPTY_STATE);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// CGD-1: the mark's lifecycle
// ---------------------------------------------------------------------------------------------------------------------

describe('[SPEC:CGD-1] the state file names the file while it is processed and is empty afterwards', () => {
  it('[SPEC:CGD-1] names the file for every block of a download and is empty once it succeeded', async () => {
    const r = await build({ remote: [[P, OVER]] });
    const entry = await entryOf(r.w, P, REMOTE_ONLY);
    expect(entry).toMatchObject({ path: P, direction: 'down' });

    await r.w.manual();

    const blocks = r.seen.filter((c) => c.call === 'getRange' && c.path === P);
    expect(blocks).toHaveLength(3);
    for (const block of blocks) expect(block.inFlight).toEqual(entry);
    expect(r.w.vault.get(P)?.body).toBe(OVER);
    expect(stateOf(r.mem)).toEqual(EMPTY_STATE);
  });

  it('[SPEC:CGD-1] is empty after a failed download too, and the failure leaves no count behind', async () => {
    const r = await build({ remote: [[P, OVER]], faults: [{ atBlock: 1, kind: 'status', status: 500 }] });
    const entry = await entryOf(r.w, P, REMOTE_ONLY);

    await r.w.manual();

    expect(errorCountOf(r.w)).toBe(1);
    const blocks = r.seen.filter((c) => c.call === 'getRange' && c.path === P);
    expect(blocks).toHaveLength(2);
    for (const block of blocks) expect(block.inFlight).toEqual(entry);
    expect(r.w.vault.has(P)).toBe(false);
    expect(stateOf(r.mem)).toEqual(EMPTY_STATE);
  });

  it('[SPEC:CGD-1] is empty after a file was skipped because the server cannot send it in parts', async () => {
    const r = await build({ remote: [[P, OVER]], serverMode: 'ignore-range' });

    await r.w.manual();

    expect([...(r.w.engine.getLastSessionSummary()?.ceilingSkippedPaths ?? [])]).toEqual([P]);
    // The file was marked and unmarked: the state file exists and holds nothing.
    expect(stateOf(r.mem)).toEqual(EMPTY_STATE);
    expect(r.mem.writes.length).toBeGreaterThan(0);
  });
});

describe.each<[string, Partial<RangedWorldInput>]>([
  ['the first sync', {}],
  ['an incremental sync', { state: [PROBE_SEED] }],
])('[SPEC:CGD-1] nothing is written when no guard applies (%s)', (_shape, extra) => {
  const expectNothingWritten = (r: Run): void => {
    expect(r.mem.files.has(STATE_PATH)).toBe(false);
    expect(r.mem.writes).toEqual([]);
  };

  it('[SPEC:CGD-1] writes nothing when the ceiling is 0, however large the file is', async () => {
    const r = await build({ remote: [[P, OVER]], settings: { maxRequestSizeMB: 0 }, ...extra });

    await r.w.manual();

    expect(r.w.vault.get(P)?.body).toBe(OVER);
    expect(requestsFor(r.w, P).map((q) => q.kind)).toEqual(['GET']);
    expectNothingWritten(r);
  });

  it('[SPEC:CGD-1] writes nothing for files at or under the ceiling, in either direction', async () => {
    const r = await build({
      remote: [['down/at.bin', AT], ['down/small.bin', SMALL]], vault: [['up/at.bin', AT], ['up/small.bin', SMALL]], ...extra,
    });

    await r.w.manual();

    expect(r.w.vault.get('down/at.bin')?.body).toBe(AT);
    expect(r.w.remote.get('up/at.bin')?.body).toBe(AT);
    expect(r.w.remote.get('up/small.bin')?.body).toBe(SMALL);
    expectNothingWritten(r);
  });
});

describe('[SPEC:CGD-1] nothing is written by the operations the user starts', () => {
  const expectNoStateWrite = (r: Run): void => {
    expect(r.mem.files.has(STATE_PATH)).toBe(false);
    expect(r.mem.writes).toEqual([]);
  };
  const expectNothingWritten = (r: Run): void => {
    expectNoStateWrite(r);
    // The operation did reach the file, so the check above is not vacuous.
    expect(requestsFor(r.w, P).length).toBeGreaterThan(0);
  };

  it('[SPEC:CGD-1] Mirror from remote', async () => {
    // The range probe draws its candidates from the listing of the latest sync and from the tracked files (docs/spec.md §9.4b).
    // Mirror hands the probe no listing, so, as in the other operations here, a tracked small file lets it find the ranges.
    const r = await build({ remote: [[P, OVER]], state: [PROBE_SEED] });

    const plan = await r.w.engine.planRemoteMirror();
    await r.w.engine.applyRemoteMirror(plan);

    expectNothingWritten(r);
  });

  it('[SPEC:CGD-1] Compare with remote', async () => {
    const r = await build({ vault: [[P, OLD]], remote: [[P, OVER]], state: [PROBE_SEED, TRACKED] });

    const result = await r.w.engine.compareWithRemote(P);

    expectNoStateWrite(r);
    // Over the ceiling, Compare reads the listed metadata and fetches no body (docs/spec.md §9.4b), so it sends no
    // request for the file: its result shows that it reached the file.
    expect(result).toMatchObject({ state: 'ok', remoteExists: true, remoteSize: OVER.length, diffAvailable: false });
    expect(requestsFor(r.w, P)).toEqual([]);
  });

  it('[SPEC:CGD-1] a manual pull', async () => {
    const r = await build({ vault: [[P, OLD]], remote: [[P, OVER]], state: [PROBE_SEED, TRACKED] });

    await r.w.engine.pullRemoteToLocal(P);

    expectNothingWritten(r);
  });

  it('[SPEC:CGD-1] a manual push', async () => {
    const r = await build({ vault: [[P, OVER]], remote: [[P, OLD]], state: [PROBE_SEED, TRACKED] });

    await r.w.engine.pushLocalToRemote(P);

    expectNothingWritten(r);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// CGD-3: one over-ceiling file at a time; files within the ceiling in parallel
// ---------------------------------------------------------------------------------------------------------------------

describe.each<[string, Partial<RangedWorldInput>]>([
  ['the first sync', {}],
  ['an incremental sync', { state: [PROBE_SEED] }],
])('[SPEC:CGD-3] files over the ceiling are processed one at a time (%s)', (_shape, extra) => {
  it('[SPEC:CGD-3] finishes one file before it starts the next, and each block is requested under its own file mark', async () => {
    const one = 'one/big.bin';
    const two = 'two/big.bin';
    const r = await build({ remote: [[one, OVER], [two, OVER_2]], ...extra });
    slowBlocks(r.w);

    await r.w.manual();

    const order = r.w.requests.filter((q) => q.kind === 'RANGE' && q.path !== PROBE_PATH).map((q) => q.path);
    expect(order).toHaveLength(6);
    // The blocks of one file are never interleaved with those of the other.
    const runs = order.filter((path, i) => i === 0 || path !== order[i - 1]);
    expect(runs).toHaveLength(2);
    expect([...runs].sort()).toEqual([one, two]);
    for (const block of r.seen.filter((c) => c.call === 'getRange' && c.path !== PROBE_PATH)) {
      expect(block.inFlight?.path).toBe(block.path);
    }
    expect(r.w.vault.get(one)?.body).toBe(OVER);
    expect(r.w.vault.get(two)?.body).toBe(OVER_2);
    expect(stateOf(r.mem)).toEqual(EMPTY_STATE);
  });
});

describe('[SPEC:CGD-3] files within the ceiling are not held back by a file over it', () => {
  const WAIT_MS = 500;

  it('[SPEC:CGD-3] downloads files within the ceiling in parallel while an over-ceiling file holds the mark', async () => {
    const smalls = ['s0/a.bin', 's1/a.bin', 's2/a.bin'];
    const r = await build({ remote: [[P, OVER], ...smalls.map((p): [string, string] => [p, SMALL])] });
    const bigStarted = deferred();
    const smallsDone = deferred();
    let finishedSmalls = 0;
    let activeSmalls = 0;
    let mostActiveSmalls = 0;
    let bigHeld = false;
    let smallsDoneWhileBigHeld = false;

    // A small file starts only after the big one has begun, and the big one waits (bounded) for the small ones.
    const realGet = r.w.client.downloadFile.getMockImplementation();
    const realRange = r.w.client.getRange.getMockImplementation();
    if (!realGet || !realRange) throw new Error('the fake server has no implementation to keep');
    r.w.client.downloadFile.mockImplementation(async (path: string) => {
      if (!smalls.includes(path)) return realGet(path);
      activeSmalls += 1;
      mostActiveSmalls = Math.max(mostActiveSmalls, activeSmalls);
      await settleOrTimeout(bigStarted.promise, WAIT_MS);
      await tick();
      const body = await realGet(path);
      activeSmalls -= 1;
      finishedSmalls += 1;
      if (finishedSmalls === smalls.length) smallsDone.resolve();
      return body;
    });
    r.w.client.getRange.mockImplementation(async (path, start, endInclusive, etag) => {
      if (path === P && !bigHeld) {
        bigHeld = true;
        bigStarted.resolve();
        await settleOrTimeout(smallsDone.promise, WAIT_MS);
        smallsDoneWhileBigHeld = finishedSmalls === smalls.length;
      }
      return realRange(path, start, endInclusive, etag);
    });

    await r.w.manual();

    expect(smallsDoneWhileBigHeld).toBe(true);
    expect(mostActiveSmalls).toBeGreaterThanOrEqual(2);
    expect(r.w.vault.get(P)?.body).toBe(OVER);
    for (const path of smalls) expect(r.w.vault.get(path)?.body).toBe(SMALL);
    expect(stateOf(r.mem)).toEqual(EMPTY_STATE);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// CGD-5 across launches
// ---------------------------------------------------------------------------------------------------------------------

/** One launch that "stops" when the second block of P is requested: returns the state file as the disk held it then. */
async function stopMidTransfer(kit: GuardKit, input: RangedWorldInput): Promise<string> {
  const r = await build(input, kit);
  const taken: { image: string | null } = { image: null };
  const real = r.w.client.getRange.getMockImplementation();
  if (!real) throw new Error('getRange has no implementation to keep');
  r.w.client.getRange.mockImplementation(async (path, start, endInclusive, etag) => {
    if (path === P && start > 0 && taken.image === null) taken.image = kit.mem.files.get(STATE_PATH) ?? null;
    return real(path, start, endInclusive, etag);
  });
  await r.w.manual();
  if (taken.image === null) throw new Error('the transfer never reached its second block');
  return taken.image;
}

describe('[SPEC:CGD-5] a version that stopped the app twice is left out on the next launch', () => {
  it('[SPEC:CGD-5] [SPEC:CGD-7] tries the file after one stop, leaves it out after two, and tries it again once it changes', async () => {
    const input: RangedWorldInput = { remote: [[P, OVER]] };

    // Launch 1 stops during the second block.
    const image1 = await stopMidTransfer(newGuardKit(), input);
    expect(JSON.parse(image1)).toMatchObject({ version: 1, inFlight: { path: P, direction: 'down' }, crashes: [] });

    // Launch 2 counts that as one stop, cleans the temp file, and still transfers the file: it stops again.
    const launch2 = newGuardKit(image1);
    await launch2.guard.load();
    expect(launch2.removedStaging).toEqual([P]);
    expect(stateOf(launch2.mem)).toMatchObject({ inFlight: null, crashes: [{ path: P, direction: 'down', count: 1 }] });
    const image2 = await stopMidTransfer(launch2, input);

    // Launch 3 counts two stops of the same version: the file is left out of the sync.
    const launch3 = newGuardKit(image2);
    await launch3.guard.load();
    expect(stateOf(launch3.mem)).toMatchObject({ inFlight: null, crashes: [{ path: P, count: 2 }] });
    const r3 = await build(input, launch3);
    Notice.instances.length = 0;

    await r3.w.manual();

    expect(requestsFor(r3.w, P)).toEqual([]);
    expect(r3.w.vault.has(P)).toBe(false);
    expect(skipNotices().map((n) => n.message)).toEqual([QUARANTINE_ONE]);

    // The remote file changes: that is another version, so it is transferred, and the old count is gone.
    r3.w.remote.set(P, { body: OVER_2, mtime: 7_000 });
    await r3.w.manual();

    expect(r3.w.vault.get(P)?.body).toBe(OVER_2);
    expect(stateOf(r3.mem)).toEqual(EMPTY_STATE);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// CGD-5 and the root-ETag short circuit (docs/spec.md §8a.5)
// ---------------------------------------------------------------------------------------------------------------------

// A left-out file is unresolved: the state lacks it or is stale for it, while the server did not change. With the root ETag
// left armed, the next sync would rebuild the remote listing from the state, read the remote as unchanged, and never meet the
// file again: no left-out check, no notice, and a local deletion or edit would be applied over the other device's edit.
describe('[SPEC:CGD-5] a sync that left a file out keeps the root-ETag short circuit off', () => {
  /** A world whose root ETag never changes, and whose file has a version that already stopped the app twice. */
  async function quarantinedWorld(input: RangedWorldInput, sides: Sides): Promise<Run> {
    const r = await build(input);
    armableRootEtag(r.w);
    await seedCrash(r, [await entryOf(r.w, P, sides)], 2);
    return r;
  }

  it('[SPEC:CGD-5] stores no root ETag after the sync that left the file out, and the next sync lists the remote for real', async () => {
    const r = await quarantinedWorld({ remote: [[P, OVER]], state: [PROBE_SEED] }, REMOTE_ONLY);

    await r.w.manual();

    expect([...(r.w.engine.getLastSessionSummary()?.quarantinedPaths ?? [])]).toEqual([P]);
    expect(scanLines(r.w, REAL_SCAN)).toHaveLength(1);
    expect(r.w.stateDB.getRemoteRootEtag()).toBeNull();
    const listingsBefore = r.w.client.getFiles.mock.calls.length;

    await r.w.manual();

    // The root ETag did not change on the server, yet the listing was real, not rebuilt from the state.
    expect(scanLines(r.w, REAL_SCAN)).toHaveLength(2);
    expect(scanLines(r.w, SHORT_CIRCUIT)).toEqual([]);
    expect(r.w.client.getFiles.mock.calls.length).toBeGreaterThan(listingsBefore);
    expect([...(r.w.engine.getLastSessionSummary()?.quarantinedPaths ?? [])]).toEqual([P]);
    expect(requestsFor(r.w, P)).toEqual([]);
    expect(r.w.stateDB.getRemoteRootEtag()).toBeNull();
  });

  it('[SPEC:CGD-5] a local deletion of a file left out never deletes the remote edit of another device, however often it syncs', async () => {
    // The file was synced, the other device edited it, and this device deleted it: the engine would restore the remote
    // version, and that download is what stopped the app twice. The state still holds the old version, with a checksum.
    const r = await quarantinedWorld({ remote: [[P, OVER_2]], state: [PROBE_SEED, TRACKED_OVER] }, REMOTE_ONLY);
    const baseline = snapshot(r.w.stateDB.getFile(P));

    for (let sync = 1; sync <= 3; sync++) {
      await r.w.manual();

      expect([...(r.w.engine.getLastSessionSummary()?.quarantinedPaths ?? [])]).toEqual([P]);
      expect(r.seen.filter((c) => c.call === 'deleteFile')).toEqual([]);
      expect(uploadsFor(r.w, P)).toEqual([]);
      expect(requestsFor(r.w, P)).toEqual([]);
      expect(r.w.remote.get(P)?.body).toBe(OVER_2);
      expect(r.w.vault.has(P)).toBe(false);
      expect(snapshot(r.w.stateDB.getFile(P))).toEqual(baseline);
      expect(errorCountOf(r.w)).toBe(0);
      expect(r.w.stateDB.getRemoteRootEtag()).toBeNull();
    }
    expect(scanLines(r.w, REAL_SCAN)).toHaveLength(3);
    expect(scanLines(r.w, SHORT_CIRCUIT)).toEqual([]);
    expect(logLines(r.w, 'crash-guard: skipped ')).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// CGD-6: notices and logs
// ---------------------------------------------------------------------------------------------------------------------

describe('[SPEC:CGD-6] a manual sync shows one notice for the files it left out, an automatic one only logs', () => {
  const SIZE_LIMIT_MB = 0.002;
  const SIZE_PATH = 'n/size.bin';
  const CEILING_PATH = 'n/ceiling.bin';
  const QUARANTINED_PATH = 'n/quarantined.bin';
  /** Over the size limit (2097 bytes). */
  const HUGE = 'h'.repeat(4000);
  /** Over the ceiling and within the size limit; the server ignores ranges, so it is skipped for the ceiling. */
  const MID = 'm'.repeat(1500);
  const QUARANTINED = 'k'.repeat(1600);

  /** One file of each kind of skip. The quarantined one would be skipped for the ceiling too, if it were processed. */
  async function threeKindsOfSkip(): Promise<Run> {
    const r = await build({
      remote: [[SIZE_PATH, HUGE], [CEILING_PATH, MID], [QUARANTINED_PATH, QUARANTINED]],
      serverMode: 'ignore-range',
      settings: { maxFileSizeMB: SIZE_LIMIT_MB },
    });
    await seedCrash(r, [await entryOf(r.w, QUARANTINED_PATH, REMOTE_ONLY)], 2);
    return r;
  }

  it('[SPEC:CGD-6] shows the quarantine notice last, after the size-limit and ceiling notices, for the time of the others', async () => {
    const r = await threeKindsOfSkip();

    await r.w.manual();

    expect(skipNotices()).toEqual([
      { message: oversizeSkipNoticeText(1, SIZE_LIMIT_MB), timeout: OVERSIZE_SKIP_NOTICE_MS },
      { message: ceilingSkipNoticeText(1, CEILING_MB), timeout: OVERSIZE_SKIP_NOTICE_MS },
      { message: QUARANTINE_ONE, timeout: OVERSIZE_SKIP_NOTICE_MS },
    ]);
    expect(logLines(r.w, 'crash-guard: session total=')).toEqual(['crash-guard: session total=1 trigger=manual notice=shown']);
    expect([...(r.w.engine.getLastSessionSummary()?.quarantinedPaths ?? [])]).toEqual([QUARANTINED_PATH]);
  });

  it('[SPEC:CGD-6] counts the files in one notice, in the plural', async () => {
    const r = await build({ remote: [['n/a.bin', QUARANTINED], ['n/b.bin', QUARANTINED]] });
    await seedCrash(r, [await entryOf(r.w, 'n/a.bin', REMOTE_ONLY), await entryOf(r.w, 'n/b.bin', REMOTE_ONLY)], 2);

    await r.w.manual();

    expect(skipNotices()).toEqual([{ message: QUARANTINE_TWO, timeout: OVERSIZE_SKIP_NOTICE_MS }]);
    expect(logLines(r.w, 'crash-guard: session total=')).toEqual(['crash-guard: session total=2 trigger=manual notice=shown']);
  });

  it('[SPEC:CGD-6] only logs in an automatic sync, which is no error and no news', async () => {
    const r = await threeKindsOfSkip();
    const entry = await entryOf(r.w, QUARANTINED_PATH, REMOTE_ONLY);

    await r.w.automatic();

    expect(skipNotices()).toEqual([]);
    expect(logLines(r.w, 'crash-guard: ')).toEqual([
      skipLineOf(entry),
      'crash-guard: session total=1 trigger=automatic notice=suppressed',
    ]);
    expect(r.w.engine.getLastSessionSummary()?.errorCount).toBe(0);
    expect(retryQueueOf(r.w)).toEqual([]);
  });

  it('[SPEC:CGD-6] only logs when the watcher left the file out', async () => {
    const r = await build({ vault: [[P, OVER]] });
    const entry = await entryOf(r.w, P, LOCAL_ONLY);
    await seedCrash(r, [entry], 2);

    await watchSync(r.w);

    expect(skipNotices()).toEqual([]);
    expect(logLines(r.w, 'crash-guard: ')).toEqual([skipLineOf(entry)]);
    expect(logLines(r.w, 'watch: FAILED ')).toEqual([]);
    expect(r.w.remote.has(P)).toBe(false);
  });

  it('[SPEC:CGD-6] shows the quarantine notice at every manual sync, not only at the first, while the root ETag does not change', async () => {
    const r = await build({ remote: [[QUARANTINED_PATH, QUARANTINED]], state: [PROBE_SEED] });
    armableRootEtag(r.w);
    await seedCrash(r, [await entryOf(r.w, QUARANTINED_PATH, REMOTE_ONLY)], 2);

    for (let sync = 1; sync <= 3; sync++) {
      Notice.instances.length = 0;

      await r.w.manual();

      expect(skipNotices()).toEqual([{ message: QUARANTINE_ONE, timeout: OVERSIZE_SKIP_NOTICE_MS }]);
      expect([...(r.w.engine.getLastSessionSummary()?.quarantinedPaths ?? [])]).toEqual([QUARANTINED_PATH]);
    }
    expect(logLines(r.w, 'crash-guard: session total=')).toEqual(Array(3).fill('crash-guard: session total=1 trigger=manual notice=shown'));
    expect(scanLines(r.w, SHORT_CIRCUIT)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// CGD-7: a changed version, and an exception
// ---------------------------------------------------------------------------------------------------------------------

describe('[SPEC:CGD-7] a changed version is processed and replaces the old count', () => {
  it('[SPEC:CGD-7] downloads a file whose remote ETag changed, and the old count is gone', async () => {
    const r = await build({ remote: [[P, OVER]] });
    await seedCrash(r, [await entryOf(r.w, P, REMOTE_ONLY)], 2);
    // The body changes, so the server's ETag does.
    r.w.remote.set(P, { body: OVER_2, mtime: 7_000 });

    await r.w.manual();

    expect(r.w.vault.get(P)?.body).toBe(OVER_2);
    expect(logLines(r.w, 'crash-guard: skipped ')).toEqual([]);
    expect(skipNotices()).toEqual([]);
    expect(stateOf(r.mem)).toEqual(EMPTY_STATE);
  });

  it('[SPEC:CGD-7] uploads a file whose local mtime changed, and the old count is gone', async () => {
    const r = await build({ vault: [[P, OVER]], state: [PROBE_SEED] });
    await seedCrash(r, [await entryOf(r.w, P, LOCAL_ONLY)], 2);
    r.w.vault.set(P, { body: OVER, mtime: 2_000 });

    await r.w.manual();

    expect(uploadsFor(r.w, P).length).toBeGreaterThan(0);
    expect(r.w.remote.get(P)?.body).toBe(OVER);
    expect(stateOf(r.mem)).toEqual(EMPTY_STATE);
  });

  it('[SPEC:CGD-7] does not bring the old count back when the new version fails', async () => {
    const r = await build({ remote: [[P, OVER]], faults: [{ atBlock: 1, kind: 'status', status: 500 }] });
    await seedCrash(r, [await entryOf(r.w, P, REMOTE_ONLY)], 2);
    r.w.remote.set(P, { body: OVER_2, mtime: 7_000 });

    await r.w.manual();

    expect(errorCountOf(r.w)).toBe(1);
    expect(stateOf(r.mem)).toEqual(EMPTY_STATE);
  });

  it('[SPEC:CGD-7] keeps the count of a version whose processing ended with an exception, without raising it', async () => {
    const r = await build({ remote: [[P, OVER]], faults: [{ atBlock: 1, kind: 'status', status: 500 }] });
    const entry = await entryOf(r.w, P, REMOTE_ONLY);
    await seedCrash(r, [entry], 1);

    await r.w.manual();

    expect(errorCountOf(r.w)).toBe(1);
    expect(stateOf(r.mem)).toEqual({ version: 1, inFlight: null, crashes: [{ ...entry, count: 1 }] });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// CGD-8: Reset vault index
// ---------------------------------------------------------------------------------------------------------------------

describe('[SPEC:CGD-8] Reset vault index clears the crash records', () => {
  it('[SPEC:CGD-8] empties the state file, and the file that was left out is processed again', async () => {
    const r = await build({ remote: [[P, OVER]] });
    await seedCrash(r, [await entryOf(r.w, P, REMOTE_ONLY)], 2);
    await r.w.manual();
    expect(requestsFor(r.w, P)).toEqual([]);
    expect(stateOf(r.mem)?.crashes).toHaveLength(1);

    await r.w.engine.resetIndex();

    expect(stateOf(r.mem)).toEqual(EMPTY_STATE);
    await r.w.manual();
    expect(r.w.vault.get(P)?.body).toBe(OVER);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// CGD-9: a state file that cannot be written
// ---------------------------------------------------------------------------------------------------------------------

describe('[SPEC:CGD-9] a state file that cannot be written does not stop the sync', () => {
  const PERSIST_FAILED = 'crash-guard: persist failed — disk full';

  it('[SPEC:CGD-9] downloads a file over the ceiling and only logs the failed write', async () => {
    const r = await build({ remote: [[P, OVER]] });
    r.mem.failWritesWith = 'disk full';

    await r.w.manual();

    expect(r.w.vault.get(P)?.body).toBe(OVER);
    expect(errorCountOf(r.w)).toBe(0);
    expect(r.guardLogs).toContain(PERSIST_FAILED);
    expect(r.mem.writes).toEqual([]);
  });

  it('[SPEC:CGD-9] uploads a file over the ceiling and only logs the failed write', async () => {
    const r = await build({ vault: [[P, OVER]], state: [PROBE_SEED] });
    r.mem.failWritesWith = 'disk full';

    await r.w.manual();

    expect(r.w.remote.get(P)?.body).toBe(OVER);
    expect(errorCountOf(r.w)).toBe(0);
    expect(r.guardLogs).toContain(PERSIST_FAILED);
  });

  it('[SPEC:CGD-9] still leaves out a version that stopped twice, whatever the disk does', async () => {
    const r = await build({ remote: [[P, OVER]] });
    await seedCrash(r, [await entryOf(r.w, P, REMOTE_ONLY)], 2);
    r.mem.failWritesWith = 'disk full';

    await r.w.manual();

    expect(requestsFor(r.w, P)).toEqual([]);
    expect(r.w.vault.has(P)).toBe(false);
    expect(errorCountOf(r.w)).toBe(0);
  });

  it('[SPEC:CGD-9] lets the watcher sync an edit although the mark cannot be written', async () => {
    const r = await build({ vault: [[P, OVER]] });
    r.mem.failWritesWith = 'disk full';

    await watchSync(r.w);

    expect(r.w.remote.get(P)?.body).toBe(OVER);
    expect(logLines(r.w, 'watch: FAILED ')).toEqual([]);
    expect(r.guardLogs).toContain(PERSIST_FAILED);
  });
});
