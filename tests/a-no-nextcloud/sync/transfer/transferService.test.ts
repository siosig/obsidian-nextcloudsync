// Direct tests for TransferService; no [SPEC:...] tags (URE-*, WSF-* and DSG-* stay with the engine-level
// suites). One file crossing in each direction; the interesting parts are the guards on either side: a lock
// held by someone else must not be treated as a failure, and a body the server contradicts must never reach
// the disk.
import { describe, it, expect, doubles } from '../../../testkit';
import { TransferService, TransferDeps } from '../../../../src/sync/transfer/TransferService';
import { SyncJournal } from '../../../../src/sync/session/SyncJournal';
import { MergeBaseRecorder } from '../../../../src/sync/session/MergeBaseRecorder';
import {
  FileState, RemoteFileInfo, SyncSessionSummary,
  FileLockedError, FeatureUnsupportedError, NetworkError,
} from '../../../../src/types';
import { IWebDAVClient } from '../../../../src/network/IWebDAVClient';
import type { StagingWriter } from '../../../../src/data/LocalAdapter';
import { RangedDownloader, RangedIntegrityError } from '../../../../src/sync/transfer/RangedDownloader';
import type { FetchToStagingResult } from '../../../../src/sync/transfer/RangedDownloader';
import { IUploadStrategy } from '../../../../src/sync/upload/IUploadStrategy';
import { sha256 } from '../../../../src/util/hash';
import { EXPECT_ABSENT, EXPECT_OVERWRITE, expectPresent } from '../../../../src/sync/transfer/localExpectation';
import { passThroughLocalWrite } from '../../support/pluginPorts';

function summary(): SyncSessionSummary {
  return {
    startedAt: 0, completedAt: null, uploadedCount: 0, downloadedCount: 0, deletedCount: 0,
    mergedCount: 0, conflictedCount: 0, errorCount: 0, retriedFiles: [], pluginsNeedingRestart: [], errors: [], oversizeSkippedPaths: new Set(), ceilingSkippedPaths: new Set(), quarantinedPaths: new Set(),
  };
}

const remote = (over: Partial<RemoteFileInfo> = {}): RemoteFileInfo => ({
  path: 'note.md', fileId: 'fid', checksum: null, etag: '"e1"', size: 11, lastModified: 2000, ...over,
});

// The hash of a body exactly as the local adapter mock returns it from readBinary.
const hashOf = (body: string): Promise<string> => sha256(new TextEncoder().encode(body).buffer);

interface Opts {
  localContent?: string | null;
  remoteBody?: ArrayBuffer;
  upload?: 'uploaded' | 'skipped';
  // What lockFile does: a token, or an error class to throw.
  lock?: 'token' | 'none' | 'locked' | 'unsupported' | 'network' | 'other';
  hasLocking?: boolean;
  oversize?: boolean;
  base?: FileState;
  // Creation time (ms) the local file has before the write; omitted = the stat carries none.
  localCtime?: number;
}

function build(o: Opts = {}, over: Partial<TransferDeps> = {}) {
  const calls = {
    put: [] as Array<{ path: string; ifMatch?: string | null }>,
    lockAttempts: 0,
    unlocked: [] as string[],
    wrote: [] as string[],
    writeMtime: [] as Array<number | undefined>,
    writeCtime: [] as Array<number | undefined>,
    uploadOpts: [] as Array<Record<string, unknown> | undefined>,
    order: [] as string[],
    setFile: [] as FileState[],
    history: [] as string[],
    retries: [] as string[],
    mergeBase: [] as string[],
    drops: [] as string[],
    logs: [] as string[],
    downloads: 0,
  };
  // `localContent: null` means no file on disk; undefined means the default body.
  let onDisk = (o.localContent === undefined ? 'local body' : o.localContent) as string;
  let statMtime = 1234;
  // Runs once, right after the next readBinary returned its bytes (a save that lands between the read and its use).
  const hooks: { afterRead?: () => void } = {};

  const client = {
    lockFile: async () => {
      calls.lockAttempts++;
      switch (o.lock) {
        case 'locked': throw new FileLockedError('note.md');
        case 'unsupported': throw new FeatureUnsupportedError('locking');
        case 'network': throw new NetworkError(500, '');
        case 'other': throw new Error('unexpected');
        case 'none': return null;
        default: return 'tok';
      }
    },
    unlockFile: async (p: string) => { calls.unlocked.push(p); },
    downloadFile: async () => {
      calls.downloads++;
      return o.remoteBody ?? new TextEncoder().encode('remote body').buffer;
    },
  } as unknown as IWebDAVClient;

  const uploadStrategy = {
    upload: async (_c: unknown, path: string, _d: unknown, _m: number, opts?: { ifMatchEtag?: string | null; ctime?: number }) => {
      calls.uploadOpts.push(opts);
      calls.put.push({ path, ifMatch: opts?.ifMatchEtag });
      return o.upload ?? 'uploaded';
    },
  } as unknown as IUploadStrategy;

  const deps: TransferDeps = {
    localAdapter: {
      stat: async () => (onDisk == null ? null : { size: onDisk.length, mtime: statMtime, ctime: o.localCtime }),
      readBinary: async () => {
        const bytes = new TextEncoder().encode(onDisk ?? '').buffer;
        const after = hooks.afterRead;
        hooks.afterRead = undefined;
        after?.();
        return bytes;
      },
      atomicWriteBinary: async (p: string, d: ArrayBuffer, mtime?: number, ctime?: number) => {
        calls.order.push('write'); calls.wrote.push(p); calls.writeMtime.push(mtime); calls.writeCtime.push(ctime); onDisk = new TextDecoder().decode(d);
      },
    } as unknown as TransferDeps['localAdapter'],
    stateDB: {
      getFile: () => o.base,
      setFile: (f: FileState) => { calls.order.push('setFile'); calls.setFile.push(f); },
    } as unknown as TransferDeps['stateDB'],
    localWrite: passThroughLocalWrite,
    // The real journal records the oversize skip and writes its one log line through this logger.
    journal: Object.assign(new SyncJournal({ logger: { log: async (m: string) => { calls.logs.push(m); } } }), {
      recordHistory: (p: string, op: string) => { calls.history.push(`${op}:${p}`); },
    }) as unknown as SyncJournal,
    mergeBase: {
      record: (p: string) => { calls.mergeBase.push(p); },
      recordBytes: (p: string) => { calls.mergeBase.push(p); },
      drop: (p: string) => { calls.drops.push(p); },
    } as unknown as MergeBaseRecorder,
    maxFileSizeMB: () => (o.oversize ? 0.000001 : 100),
    // The request ceiling is off here, so every file takes the single-GET path; the ranged suites below override both.
    maxRequestSizeMB: () => 0,
    ranged: {} as unknown as RangedDownloader,
    hasFilesLocking: () => o.hasLocking === true,
    // This suite models a Nextcloud server (checksums come back from PROPFIND), which is the branch that keeps
    // recording the local hash and makes no extra request after an upload.
    clientReportsChecksums: () => true,
    queueRetry: (p: string) => { calls.retries.push(p); },
    ...over,
  };

  return {
    transfer: new TransferService(deps), client, uploadStrategy, calls,
    diskContent: () => onDisk,
    setLocal: (c: string | null) => { onDisk = c as string; },
    setMtime: (m: number) => { statMtime = m; },
    hooks, deps,
  };
}

describe('TransferService.uploadFile', () => {
  it('does nothing when the local file has vanished', async () => {
    const { transfer, client, uploadStrategy, calls, setLocal } = build();
    setLocal(null);
    await transfer.uploadFile(client, uploadStrategy, 'note.md', 'h', 'r', 'etag', remote(), summary());
    expect(calls.put).toEqual([]);
  });

  it('sends the known remote etag as a precondition so a changed remote is rejected', async () => {
    const { transfer, client, uploadStrategy, calls } = build();
    await transfer.uploadFile(client, uploadStrategy, 'note.md', 'h', 'r', 'etag', remote({ etag: '"r9"' }), summary());
    expect(calls.put).toEqual([{ path: 'note.md', ifMatch: '"r9"' }]);
  });

  it('sends no precondition for a file that is not on the server yet', async () => {
    const { transfer, client, uploadStrategy, calls } = build();
    await transfer.uploadFile(client, uploadStrategy, 'new.md', 'h', 'r', 'etag', remote({ etag: null }), summary());
    expect(calls.put[0].ifMatch).toBeNull();
  });

  it('records the hash of what the server now holds, not what it held before', async () => {
    // Keeping the PRE-upload remote id made every following sync read "remote changed" and download the file
    // we had just uploaded, forever.
    const { transfer, client, uploadStrategy, calls } = build();
    const s = summary();
    await transfer.uploadFile(client, uploadStrategy, 'note.md', 'local-hash', 'OLD-REMOTE', 'etag', remote(), s);
    expect(s.uploadedCount).toBe(1);
    // The recorded id is the hash of the bytes actually sent, not the classification-time hash argument.
    expect(calls.setFile[0]).toMatchObject({ remoteId: await hashOf('local body'), idType: 'sha256', isConflicted: false });
    expect(calls.history).toEqual(['uploaded:note.md']);
    expect(calls.mergeBase).toEqual(['note.md']);
  });

  it('stamps the pre-read stat signature so the next sync can skip re-hashing', async () => {
    const { transfer, client, uploadStrategy, calls } = build();
    await transfer.uploadFile(client, uploadStrategy, 'note.md', 'h', 'r', 'etag', remote(), summary());
    expect(calls.setFile[0]).toMatchObject({ localMtime: 1234 });
  });

  it('records nothing when the strategy skipped the upload [SPEC:OSN-1]', async () => {
    const { transfer, client, uploadStrategy, calls } = build({ upload: 'skipped' });
    const s = summary();
    await transfer.uploadFile(client, uploadStrategy, 'note.md', 'h', 'r', 'etag', remote(), s);
    expect(s.uploadedCount).toBe(0);
    expect(calls.setFile).toEqual([]);
    expect(calls.retries).toEqual([]); // a size skip is permanent, not transient
    // The skip itself is recorded once for the end-of-sync notice: the path joins the summary set and one
    // log line carries the direction, the measured size and the limit.
    expect(s.oversizeSkippedPaths.has('note.md')).toBe(true);
    expect(calls.logs.filter((l) => l.startsWith('size-limit: skipped upload ('))).toEqual([
      'size-limit: skipped upload (10B > 100MB) → note.md',
    ]);
  });

  it('propagates an upload failure rather than recording a half-success', async () => {
    const { transfer, client, calls } = build();
    const failing = {
      upload: async () => { throw new Error('PUT failed'); },
    } as unknown as IUploadStrategy;
    await expect(
      transfer.uploadFile(client, failing, 'note.md', 'h', 'r', 'etag', remote(), summary()),
    ).rejects.toThrow('PUT failed');
    expect(calls.setFile).toEqual([]);
    expect(calls.history).toEqual([]);
  });
});

describe('[SPEC:ETG-1] uploadFile records what it sent', () => {
  // docs/spec.md §5.3b, docs/plan.md §7.4: the signature comes from the stat taken before the read, and the
  // hash is that of the bytes sent, so a save during the PUT leaves a baseline the next sync sees as changed.
  const SENT = 'local body';
  const CHANGED = 'changed body';

  function savingDuringPut(setLocal: (c: string | null) => void, calls: { uploadOpts: Array<Record<string, unknown> | undefined> }) {
    return {
      upload: async (_c: unknown, _p: string, _d: unknown, _m: number, opts?: Record<string, unknown>) => {
        calls.uploadOpts.push(opts);
        setLocal(CHANGED); // an edit saved while the PUT is in flight
        return 'uploaded';
      },
    } as unknown as IUploadStrategy;
  }

  it('records the pre-read signature and the sent hash when a save lands during the PUT', async () => {
    const { transfer, client, calls, setLocal } = build();
    await transfer.uploadFile(client, savingDuringPut(setLocal, calls), 'note.md', await hashOf(SENT), 'r', 'etag', remote(), summary());
    const sentHash = await hashOf(SENT);
    expect(calls.setFile).toHaveLength(1);
    expect(calls.setFile[0].localMtime).toBe(1234);
    expect(calls.setFile[0].localSize).toBe(SENT.length); // not CHANGED.length: no re-stat after the PUT
    expect(calls.setFile[0].localHash).toBe(sentHash);
    expect(calls.setFile[0].remoteId).toBe(sentHash);
    expect(calls.setFile[0].remoteMtime).toBe(2000);
  });

  it('records the sent hash, not the classification hash, and logs the difference once', async () => {
    const logs: string[] = [];
    const { transfer, client, uploadStrategy, calls } = build({}, { logger: { log: async (m: string) => { logs.push(m); } } });
    await transfer.uploadFile(client, uploadStrategy, 'note.md', 'stale', 'r', 'etag', remote(), summary());
    const sentHash = await hashOf(SENT);
    expect(calls.setFile[0].localHash).toBe(sentHash);
    expect(calls.setFile[0].remoteId).toBe(sentHash);
    expect(logs.filter((l) => l === 'upload: "note.md" changed after it was classified → recording the body actually sent')).toHaveLength(1);
  });

  it('logs nothing when the sent hash is the classification hash', async () => {
    const logs: string[] = [];
    const { transfer, client, uploadStrategy } = build({}, { logger: { log: async (m: string) => { logs.push(m); } } });
    await transfer.uploadFile(client, uploadStrategy, 'note.md', await hashOf(SENT), 'r', 'etag', remote(), summary());
    expect(logs.filter((l) => l.startsWith('upload: "note.md" changed after'))).toEqual([]);
  });

  it('hands the sent hash to the upload strategy as precomputedSha256', async () => {
    const { transfer, client, uploadStrategy, calls } = build();
    await transfer.uploadFile(client, uploadStrategy, 'note.md', 'stale', 'r', 'etag', remote(), summary());
    expect(calls.uploadOpts[0]?.precomputedSha256).toBe(await hashOf(SENT));
  });

  it('records the sent hash in the history entry as well', async () => {
    const recorded: Array<Record<string, unknown> | undefined> = [];
    const { transfer, client, uploadStrategy } = build({}, {
      journal: Object.assign(new SyncJournal({}), {
        recordHistory: (_p: string, _op: string, _x: unknown, detail?: Record<string, unknown>) => { recorded.push(detail); },
      }) as unknown as SyncJournal,
    });
    await transfer.uploadFile(client, uploadStrategy, 'note.md', 'stale', 'r', 'etag', remote(), summary());
    expect(recorded[0]?.localHash).toBe(await hashOf(SENT));
  });
});

describe('TransferService — locking is fixed OFF, and that is the point', () => {
  // File locking is pinned off for every user: lost-update safety is the always-on If-Match precondition,
  // without LOCK/UNLOCK round-trips. The lock mechanism is retained but never engaged from the sync path, so
  // these tests pin the ABSENCE of lock traffic. If the fixed flag is turned back on they fail, which is the
  // signal to write the tests that path would then need.

  it('issues no lock request even when the server advertises the capability', async () => {
    const { transfer, client, uploadStrategy, calls } = build({ hasLocking: true });
    await transfer.uploadFile(client, uploadStrategy, 'note.md', 'h', 'r', 'etag', remote(), summary());
    expect(calls.lockAttempts).toBe(0);
    expect(calls.unlocked).toEqual([]);
    expect(calls.put).toHaveLength(1); // the upload still happens, guarded by If-Match instead
  });

  it('hands every caller a null token without touching the network', async () => {
    // Conflict resolution, clean-side writes and directory deletes all take this same lock.
    const { transfer, client, calls } = build({ hasLocking: true });
    expect(await transfer.acquireLock(client, 'note.md')).toBeNull();
    expect(calls.lockAttempts).toBe(0);
  });

  it('releasing a null token is a no-op rather than an unlock request', async () => {
    const { transfer, client, calls } = build({ hasLocking: true });
    await transfer.releaseLock(client, 'note.md', null);
    expect(calls.unlocked).toEqual([]);
  });

  it('still releases a token it was actually given', async () => {
    const { transfer, client, calls } = build();
    await transfer.releaseLock(client, 'note.md', 'tok');
    expect(calls.unlocked).toEqual(['note.md']);
  });
});

describe('TransferService.downloadFile', () => {
  it('writes the body, passes the remote mtime to the write, and converges the state DB [SPEC:MT-1]', async () => {
    const body = new TextEncoder().encode('remote body').buffer;
    const { transfer, client, calls, diskContent } = build({ remoteBody: body });
    const s = summary();
    await transfer.downloadFile(client, remote({ size: body.byteLength }), 'rid', 'etag', s, EXPECT_OVERWRITE);
    expect(diskContent()).toBe('remote body');
    expect(calls.writeMtime).toEqual([2000]);
    expect(s.downloadedCount).toBe(1);
    expect(calls.history).toEqual(['downloaded:note.md']);
    expect(calls.setFile[0]).toMatchObject({ remoteId: 'rid', idType: 'etag', isConflicted: false });
    expect(calls.mergeBase).toEqual(['note.md']);
  });

  it('records the hash of the bytes it actually received', async () => {
    const body = new TextEncoder().encode('remote body').buffer;
    const { transfer, client, calls } = build({ remoteBody: body });
    await transfer.downloadFile(client, remote({ size: body.byteLength }), 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(calls.setFile[0].localHash).toBe(await sha256(body));
  });

  it('skips an oversized remote BEFORE the GET, permanently and without an error [SPEC:OSN-1]', async () => {
    // Re-fetching would fail the same way every sync until the cap is raised, which self-heals.
    const { transfer, client, calls } = build({ oversize: true });
    const s = summary();
    await transfer.downloadFile(client, remote(), 'rid', 'etag', s, EXPECT_OVERWRITE);
    expect(calls.downloads).toBe(0);
    expect(calls.wrote).toEqual([]);
    expect(calls.retries).toEqual([]);
    expect(s.errorCount).toBe(0);
    // Recorded for the end-of-sync notice instead of a per-file notice (remote() is 11 B; the oversize cap
    // is 0.000001 MB).
    expect(s.oversizeSkippedPaths.has('note.md')).toBe(true);
    expect(calls.logs.filter((l) => l.startsWith('size-limit: skipped download ('))).toEqual([
      'size-limit: skipped download (11B > 0.000001MB) → note.md',
    ]);
  });

  it('refuses an EMPTY body for a file advertised as non-empty, keeping local intact', async () => {
    const { transfer, client, calls, diskContent } = build({ remoteBody: new ArrayBuffer(0), base: { isConflicted: false } as FileState });
    const s = summary();
    await transfer.downloadFile(client, remote({ size: 20 }), 'rid', 'etag', s, EXPECT_OVERWRITE);
    expect(calls.wrote).toEqual([]);
    expect(diskContent()).toBe('local body');
    expect(s.errorCount).toBe(1);
    expect(calls.retries).toEqual(['note.md']);
    expect(calls.setFile[0].isConflicted).toBe(true); // surfaced in the UI
  });

  it('ACCEPTS a non-zero length that disagrees with the advertised size', async () => {
    // Obsidian's requestUrl on iOS reports a byte count that drifts from content-length on multi-byte text;
    // flagging any mismatch refused legitimate downloads outright.
    const body = new TextEncoder().encode('x').buffer;
    const { transfer, client, calls } = build({ remoteBody: body });
    const s = summary();
    await transfer.downloadFile(client, remote({ size: 9999 }), 'rid', 'etag', s, EXPECT_OVERWRITE);
    expect(s.errorCount).toBe(0);
    expect(calls.wrote).toEqual(['note.md']);
  });

  it('accepts a legitimately empty remote file', async () => {
    const { transfer, client, calls } = build({ remoteBody: new ArrayBuffer(0) });
    const s = summary();
    await transfer.downloadFile(client, remote({ size: 0 }), 'rid', 'etag', s, EXPECT_OVERWRITE);
    expect(s.errorCount).toBe(0);
    expect(calls.wrote).toEqual(['note.md']);
  });

  it('does not stamp an mtime the server did not give [SPEC:MT-3]', async () => {
    const body = new TextEncoder().encode('b').buffer;
    const { transfer, client, calls } = build({ remoteBody: body });
    await transfer.downloadFile(client, remote({ size: 1, lastModified: 0 }), 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(calls.writeMtime).toEqual([undefined]);
    expect(calls.writeMtime[0]).toBeUndefined();
  });
});

describe('[SPEC:CPS-19] downloadFile writes through LocalWritePort', () => {
  const fakePort = () => ({ mtimeFor: doubles.fn(() => 42), written: doubles.fn() });

  it('writes with the mtime the port chooses and reports the write once, after it', async () => {
    const body = new TextEncoder().encode('remote body').buffer;
    const localWrite = fakePort();
    const { transfer, client, calls } = build({ remoteBody: body }, { localWrite });
    const r = remote({ size: body.byteLength, lastModified: 2000 });
    localWrite.written.mockImplementation(() => { expect(calls.wrote).toEqual(['note.md']); });
    await transfer.downloadFile(client, r, 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(localWrite.mtimeFor).toHaveBeenCalledWith('note.md', 2000);
    expect(calls.writeMtime).toEqual([42]);
    expect(localWrite.written).toHaveBeenCalledTimes(1);
    expect(localWrite.written).toHaveBeenCalledWith('note.md');
  });

  it('passes undefined to the port when the server gave no mtime', async () => {
    const body = new TextEncoder().encode('b').buffer;
    const localWrite = fakePort();
    const { transfer, client } = build({ remoteBody: body }, { localWrite });
    await transfer.downloadFile(client, remote({ size: 1, lastModified: 0 }), 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(localWrite.mtimeFor).toHaveBeenCalledWith('note.md', undefined);
  });

  it('does not report a write when the local file already has the same content', async () => {
    const body = new TextEncoder().encode('same').buffer;
    const localWrite = fakePort();
    const { transfer, client, calls } = build({ remoteBody: body, localContent: 'same' }, { localWrite });
    await transfer.downloadFile(client, remote({ size: body.byteLength }), 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(calls.wrote).toEqual([]);
    expect(localWrite.written).toHaveBeenCalledTimes(0);
  });
});

describe('[SPEC:CT-2] downloadFile writes the earlier of the local and server creation times', () => {
  const T_NEW = 1700000000000;
  const T_OLD = 1690000000000;
  const bodyOf = () => new TextEncoder().encode('remote body').buffer;

  async function ctimeArg(o: Opts, creationTime: number | undefined): Promise<number | undefined> {
    const { transfer, client, calls } = build({ remoteBody: bodyOf(), ...o });
    await transfer.downloadFile(client, remote({ size: 11, creationTime }), 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(calls.writeCtime).toHaveLength(1);
    return calls.writeCtime[0];
  }

  it('passes the server value for a new download (nothing on disk before)', async () => {
    expect(await ctimeArg({ localContent: null }, T_NEW)).toBe(T_NEW);
  });

  it('keeps the older local creation time when overwriting', async () => {
    expect(await ctimeArg({ localCtime: T_OLD }, T_NEW)).toBe(T_OLD);
  });

  it('takes the server value when the local creation time is newer', async () => {
    expect(await ctimeArg({ localCtime: T_NEW }, T_OLD)).toBe(T_OLD);
  });

  it('keeps the pre-write local value when the server gave none', async () => {
    expect(await ctimeArg({ localCtime: T_OLD }, undefined)).toBe(T_OLD);
  });

  it('passes undefined (write time applies) when neither side is valid', async () => {
    expect(await ctimeArg({}, undefined)).toBeUndefined();
    expect(await ctimeArg({ localCtime: 0 }, 0)).toBeUndefined();
  });

  it('leaves the mtime argument as before (a data.json gets the write time as mtime, the creation time still aligns) [SPEC:CPS-19]', async () => {
    const localWrite = { mtimeFor: doubles.fn(() => 5000), written: doubles.fn() };
    const { transfer, client, calls } = build({ remoteBody: bodyOf(), localContent: null }, { localWrite });
    await transfer.downloadFile(
      client, remote({ path: 'plugins/p/data.json', size: 11, lastModified: 2000, creationTime: T_NEW }), 'rid', 'etag', summary(), EXPECT_OVERWRITE,
    );
    expect(calls.writeMtime).toEqual([5000]);
    expect(calls.writeCtime).toEqual([T_NEW]);
  });
});

describe('[SPEC:CT-6] downloadFile aligns the creation time after the write', () => {
  it('calls align(client, remote) once with no third argument, after setFile', async () => {
    const align = doubles.fn(async (_c: IWebDAVClient, _r: RemoteFileInfo) => { /* replaced below to log into the shared order */ });
    const { transfer, client, calls } = build({}, { creationTime: { align } });
    align.mockImplementation(async () => { calls.order.push('align'); });
    const r = remote({ size: 11, creationTime: 1700000000000 });
    await transfer.downloadFile(client, r, 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(align).toHaveBeenCalledTimes(1);
    expect(align.mock.calls[0]).toHaveLength(2);
    expect(align).toHaveBeenCalledWith(client, r);
    expect(calls.order).toEqual(['write', 'setFile', 'align']);
  });

  it('does not throw when no aligner is wired', async () => {
    const { transfer, client, calls } = build({});
    await expect(transfer.downloadFile(client, remote({ size: 11, creationTime: 1700000000000 }), 'rid', 'etag', summary(), EXPECT_OVERWRITE)).resolves.toBeUndefined();
    expect(calls.wrote).toEqual(['note.md']);
  });
});

describe('[SPEC:CT-6] downloadFile converges the creation time when the body is identical', () => {
  it('calls align(client, remote, localStat) once after setFile and does not write the body', async () => {
    const body = new TextEncoder().encode('same').buffer;
    const align = doubles.fn(async (_c: IWebDAVClient, _r: RemoteFileInfo, _s?: unknown) => { /* logged below */ });
    const { transfer, client, calls } = build({ remoteBody: body, localContent: 'same', localCtime: 1700000000000 }, { creationTime: { align } });
    align.mockImplementation(async () => { calls.order.push('align'); });
    const r = remote({ size: body.byteLength, creationTime: 1690000000000 });
    await transfer.downloadFile(client, r, 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(calls.wrote).toEqual([]);
    expect(align).toHaveBeenCalledTimes(1);
    expect(align).toHaveBeenCalledWith(client, r, { size: 4, mtime: 1234, ctime: 1700000000000 });
    expect(calls.order).toEqual(['setFile', 'align']);
  });

  it('does not throw when no aligner is wired', async () => {
    const body = new TextEncoder().encode('same').buffer;
    const { transfer, client, calls } = build({ remoteBody: body, localContent: 'same' });
    await expect(transfer.downloadFile(client, remote({ size: body.byteLength }), 'rid', 'etag', summary(), EXPECT_OVERWRITE)).resolves.toBeUndefined();
    expect(calls.wrote).toEqual([]);
  });
});

describe('[SPEC:ETG-5] downloadFile defers when the local file changed during the GET', () => {
  // docs/spec.md §5.3b: the file was classified as 'local body'; the body fetched afterwards must not overwrite an
  // edit that was saved while the GET was in flight.
  const REMOTE = 'remote body';
  const remoteBytes = (): ArrayBuffer => new TextEncoder().encode(REMOTE).buffer;
  const BASE: FileState = {
    path: 'note.md', localHash: 'base-hash', remoteId: 'base-rid', idType: 'etag', size: 4, mtime: 500,
    remoteFileId: 'fid', isConflicted: false, localMtime: 1234, localSize: 10, remoteMtime: 1500,
  };

  it('does not write, keeps hash and remote id, drops only the signature and queues a retry', async () => {
    const o = build({ base: BASE, remoteBody: remoteBytes() });
    doubles.spyOn(o.client, 'downloadFile').mockImplementation(async () => {
      o.setLocal('edited body');
      o.setMtime(5555);
      return remoteBytes();
    });
    const s = summary();
    await o.transfer.downloadFile(o.client, remote({ size: REMOTE.length }), 'rid', 'etag', s, expectPresent(await hashOf('local body')));
    expect(o.calls.wrote).toEqual([]);
    expect(o.diskContent()).toBe('edited body');
    expect(o.calls.retries).toEqual(['note.md']);
    expect(o.calls.setFile).toHaveLength(1);
    expect(o.calls.setFile[0].localMtime).toBeUndefined();
    expect(o.calls.setFile[0].localSize).toBeUndefined();
    expect(o.calls.setFile[0].localHash).toBe(BASE.localHash);
    expect(o.calls.setFile[0].remoteId).toBe(BASE.remoteId);
    expect(s.downloadedCount).toBe(0);
    expect(s.errorCount).toBe(0);
    expect(o.calls.history).toEqual([]);
    expect(o.calls.mergeBase).toEqual([]);
  });
});

describe('[SPEC:ETG-6] downloadFile writes when the content is what was classified', () => {
  const REMOTE = 'remote body';
  const remoteBytes = (): ArrayBuffer => new TextEncoder().encode(REMOTE).buffer;

  async function download(during?: (o: ReturnType<typeof build>) => void) {
    const o = build({ remoteBody: remoteBytes() });
    doubles.spyOn(o.client, 'downloadFile').mockImplementation(async () => { during?.(o); return remoteBytes(); });
    await o.transfer.downloadFile(o.client, remote({ size: REMOTE.length }), 'rid', 'etag', summary(), expectPresent(await hashOf('local body')));
    return o;
  }

  it('writes when nothing happens during the GET', async () => {
    const o = await download();
    expect(o.calls.wrote).toEqual(['note.md']);
    expect(o.calls.retries).toEqual([]);
  });

  it('writes when only the mtime changed during the GET (the content is compared, not the signature)', async () => {
    const o = await download((x) => x.setMtime(9999));
    expect(o.calls.wrote).toEqual(['note.md']);
    expect(o.calls.retries).toEqual([]);
  });

  it('writes when the file was edited and put back to the classified content during the GET', async () => {
    const o = await download((x) => { x.setLocal('x'); x.setLocal('local body'); });
    expect(o.calls.wrote).toEqual(['note.md']);
    expect(o.calls.retries).toEqual([]);
  });

  it('does not write an identical body and records the stat taken before the read', async () => {
    const body = new TextEncoder().encode('same').buffer;
    const o = build({ remoteBody: body, localContent: 'same' });
    // The file is saved again right after the read: the signature must still be the pre-read stat.
    o.hooks.afterRead = () => o.setMtime(9999);
    await o.transfer.downloadFile(o.client, remote({ size: body.byteLength }), 'rid', 'etag', summary(), expectPresent(await hashOf('same')));
    expect(o.calls.wrote).toEqual([]);
    expect(o.calls.retries).toEqual([]);
    expect(o.calls.setFile).toHaveLength(1);
    expect(o.calls.setFile[0].localMtime).toBe(1234);
    expect(o.calls.setFile[0].localSize).toBe(4);
    expect(o.calls.setFile[0].localHash).toBe(await hashOf('same'));
  });
});

describe('[SPEC:ETG-7] downloadFile with an absent expectation', () => {
  const REMOTE = 'remote body';
  const remoteBytes = (): ArrayBuffer => new TextEncoder().encode(REMOTE).buffer;

  it('does not overwrite a file created during the GET', async () => {
    const o = build({ localContent: null, remoteBody: remoteBytes() });
    doubles.spyOn(o.client, 'downloadFile').mockImplementation(async () => { o.setLocal('created'); return remoteBytes(); });
    const s = summary();
    await o.transfer.downloadFile(o.client, remote({ size: REMOTE.length }), 'rid', 'etag', s, EXPECT_ABSENT);
    expect(o.calls.wrote).toEqual([]);
    expect(o.diskContent()).toBe('created');
    expect(o.calls.retries).toEqual(['note.md']);
    expect(s.errorCount).toBe(0);
  });

  it('writes when the file is still absent after the GET', async () => {
    const o = build({ localContent: null, remoteBody: remoteBytes() });
    await o.transfer.downloadFile(o.client, remote({ size: REMOTE.length }), 'rid', 'etag', summary(), EXPECT_ABSENT);
    expect(o.calls.wrote).toEqual(['note.md']);
    expect(o.calls.retries).toEqual([]);
  });

  it('does not recreate a file deleted during the GET', async () => {
    const o = build({ remoteBody: remoteBytes() });
    doubles.spyOn(o.client, 'downloadFile').mockImplementation(async () => { o.setLocal(null); return remoteBytes(); });
    await o.transfer.downloadFile(o.client, remote({ size: REMOTE.length }), 'rid', 'etag', summary(), expectPresent(await hashOf('local body')));
    expect(o.calls.wrote).toEqual([]);
    expect(o.diskContent()).toBeNull();
    expect(o.calls.retries).toEqual(['note.md']);
  });
});

describe('[SPEC:ETG-5] a failing re-check writes nothing', () => {
  it('propagates the stat error and leaves the file, the baseline and the history untouched', async () => {
    const body = new TextEncoder().encode('remote body').buffer;
    const o = build({ remoteBody: body });
    // downloadFile calls stat only after the GET, so the first call is the re-check.
    doubles.spyOn(o.deps.localAdapter, 'stat').mockRejectedValueOnce(new Error('io'));
    await expect(
      o.transfer.downloadFile(o.client, remote({ size: body.byteLength }), 'rid', 'etag', summary(), expectPresent(await hashOf('local body'))),
    ).rejects.toThrow('io');
    expect(o.calls.wrote).toEqual([]);
    expect(o.calls.setFile).toEqual([]);
    expect(o.calls.mergeBase).toEqual([]);
    expect(o.calls.history).toEqual([]);
  });
});

describe('[SPEC:CT-4] uploadFile sends the creation time with the PUT', () => {
  const T_NEW = 1700000000000;
  const T_OLD = 1690000000000;

  async function optsOf(localCtime: number | undefined, over: Partial<RemoteFileInfo>) {
    const { transfer, client, uploadStrategy, calls } = build({ localCtime });
    await transfer.uploadFile(client, uploadStrategy, 'note.md', 'h', 'r', 'etag', remote(over), summary());
    expect(calls.uploadOpts).toHaveLength(1);
    return calls.uploadOpts[0];
  }

  it('passes exactly { ifMatchEtag, ctime, precomputedSha256 } as the fifth argument', async () => {
    const opts = await optsOf(T_OLD, { etag: '"r9"', creationTime: T_NEW });
    // precomputedSha256 is the hash of the bytes sent (docs/spec.md §5.3b); the other two keys are unchanged.
    expect(opts).toEqual({ ifMatchEtag: '"r9"', ctime: T_OLD, precomputedSha256: await hashOf('local body') });
  });

  it('sends ctime undefined when the server value is unknown', async () => {
    const opts = await optsOf(T_OLD, { creationTime: undefined });
    expect(opts).toEqual({ ifMatchEtag: '"e1"', ctime: undefined, precomputedSha256: await hashOf('local body') });
  });

  it('sends the local value when the server holds 0 and the local value is valid', async () => {
    const opts = await optsOf(T_NEW, { creationTime: 0 });
    expect(opts?.ctime).toBe(T_NEW);
  });

  it('sends the server value when it is older than the local one', async () => {
    const opts = await optsOf(T_NEW, { creationTime: T_OLD });
    expect(opts?.ctime).toBe(T_OLD);
  });

  it('sends the local value when it is older than the server one', async () => {
    const opts = await optsOf(T_OLD, { creationTime: T_NEW });
    expect(opts?.ctime).toBe(T_OLD);
  });

  it('sends ctime undefined when neither side is valid', async () => {
    const opts = await optsOf(undefined, { creationTime: 0 });
    expect(opts?.ctime).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Ranged writes (docs/spec.md §9.4b). The RangedDownloader is replaced by a fake whose result each test chooses;
// the real one is tested in rangedDownloader.test.ts. What is checked here is what TransferService does with each
// result: the order of the staging commit and the state write, and which side effects each outcome has.
// ---------------------------------------------------------------------------------------------------------------

const CEILING_MB = 1;
const CEILING_BYTES = 1048576;
const LOCAL_BODY = 'local body'; // 10 bytes: the default local content of build()
const REMOTE_BODY = 'remote body'; // 11 bytes: remote() declares size 11
const STREAMED_HASH = 'streamed-hash';

function rangedWorld(o: Opts = {}, over: Partial<TransferDeps> = {}) {
  const staging = {
    tmpPath: '.note.md.tmp',
    append: doubles.fn(async (_block: ArrayBuffer): Promise<void> => undefined),
    discard: doubles.fn(async (): Promise<void> => undefined),
    commit: doubles.fn(async (_expectedSize: number): Promise<void> => undefined),
  };
  const fetched: { next: FetchToStagingResult | Error } = {
    next: { kind: 'staged', staging: staging as StagingWriter, sha256: STREAMED_HASH, size: REMOTE_BODY.length },
  };
  const fetchToStaging = doubles.fn(async (..._args: unknown[]): Promise<FetchToStagingResult> => {
    if (fetched.next instanceof Error) throw fetched.next;
    return fetched.next;
  });
  const world = build(o, {
    maxRequestSizeMB: () => CEILING_MB,
    ranged: { fetchToStaging } as unknown as RangedDownloader,
    logger: { log: async (m: string) => { world.calls.logs.push(m); } },
    ...over,
  });
  // The staged body replaces the local file when the commit runs, in the order the real writer does.
  staging.commit.mockImplementation(async () => { world.calls.order.push('commit'); world.setLocal(REMOTE_BODY); });
  return { ...world, staging, fetched, fetchToStaging };
}

const TIME_NEW = 1700000000000;

describe('TransferService.isRemoteOverRequestCeiling', () => {
  it('is false at the ceiling and true one byte over, using the live setting', () => {
    let mb = CEILING_MB;
    const { transfer } = build({}, { maxRequestSizeMB: () => mb });
    expect(transfer.isRemoteOverRequestCeiling(remote({ size: CEILING_BYTES }))).toBe(false);
    expect(transfer.isRemoteOverRequestCeiling(remote({ size: CEILING_BYTES + 1 }))).toBe(true);
    mb = 0;
    expect(transfer.isRemoteOverRequestCeiling(remote({ size: CEILING_BYTES * 100 }))).toBe(false);
  });
});

describe('TransferService.downloadFile over the request ceiling', () => {
  it('takes the ranged path and never calls downloadFile on the client', async () => {
    const w = rangedWorld({ localContent: null });
    const s = summary();
    await w.transfer.downloadFile(w.client, remote({ size: CEILING_BYTES + 1 }), 'rid', 'etag', s, EXPECT_ABSENT);
    expect(w.fetchToStaging).toHaveBeenCalledTimes(1);
    expect(w.calls.downloads).toBe(0);
    expect(w.staging.commit).toHaveBeenCalledWith(CEILING_BYTES + 1);
    expect(w.calls.wrote).toEqual([]);
    expect(s.downloadedCount).toBe(1);
  });

  it('keeps the single GET at exactly the ceiling and when the ceiling is 0', async () => {
    const atCeiling = rangedWorld();
    await atCeiling.transfer.downloadFile(atCeiling.client, remote({ size: CEILING_BYTES }), 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(atCeiling.fetchToStaging).not.toHaveBeenCalled();
    expect(atCeiling.calls.downloads).toBe(1);

    const off = rangedWorld({}, { maxRequestSizeMB: () => 0 });
    await off.transfer.downloadFile(off.client, remote({ size: CEILING_BYTES * 50 }), 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(off.fetchToStaging).not.toHaveBeenCalled();
    expect(off.calls.downloads).toBe(1);
  });

  it('checks the file size limit first: a file over it is skipped without any ranged request', async () => {
    const w = rangedWorld({ oversize: true });
    const s = summary();
    await w.transfer.downloadFile(w.client, remote({ size: CEILING_BYTES + 1 }), 'rid', 'etag', s, EXPECT_OVERWRITE);
    expect(w.fetchToStaging).not.toHaveBeenCalled();
    expect(s.oversizeSkippedPaths.has('note.md')).toBe(true);
    expect(s.ceilingSkippedPaths.size).toBe(0);
  });
});

describe('TransferService.writeRemoteRanged: written', () => {
  it('commits the staged body, then records the state like a single GET [SPEC:RQC-15]', async () => {
    const localWrite = { mtimeFor: doubles.fn((_p: string, _m?: number) => 5000), written: doubles.fn() };
    const align = doubles.fn(async (_c: IWebDAVClient, _r: RemoteFileInfo) => undefined);
    const w = rangedWorld({ localCtime: TIME_NEW + 5000 }, { localWrite, creationTime: { align } });
    align.mockImplementation(async () => { w.calls.order.push('align'); });
    const r = remote({ size: REMOTE_BODY.length, lastModified: 2000, creationTime: TIME_NEW });
    const s = summary();

    const outcome = await w.transfer.writeRemoteRanged(
      w.client, r, 'rid', 'etag', s, expectPresent(await hashOf(LOCAL_BODY)), 'download',
    );

    expect(outcome).toBe('written');
    // The mtime and the creation time (the earlier of the two) travel with the staging writer.
    expect(localWrite.mtimeFor).toHaveBeenCalledWith('note.md', 2000);
    expect(w.fetchToStaging).toHaveBeenCalledWith(w.client, r, CEILING_MB, 'note.md', 5000, TIME_NEW);
    expect(w.staging.commit).toHaveBeenCalledWith(REMOTE_BODY.length);
    expect(w.calls.wrote).toEqual([]);
    expect(localWrite.written).toHaveBeenCalledWith('note.md');
    expect(s.downloadedCount).toBe(1);
    expect(w.calls.history).toEqual(['downloaded:note.md']);
    expect(w.calls.order).toEqual(['commit', 'setFile', 'align']);
    expect(w.calls.setFile).toHaveLength(1);
    expect(w.calls.setFile[0]).toMatchObject({
      path: 'note.md', localHash: STREAMED_HASH, remoteId: 'rid', idType: 'etag', size: REMOTE_BODY.length,
      mtime: 2000, remoteMtime: 2000, localMtime: 1234, localSize: REMOTE_BODY.length,
      remoteFileId: 'fid', isConflicted: false,
    });
    expect(w.calls.drops).toEqual(['note.md']);
    expect(w.calls.mergeBase).toEqual([]); // the body is not in memory, so no base is recorded
    expect(align).toHaveBeenCalledWith(w.client, r);
    expect(align.mock.calls[0]).toHaveLength(2);
    expect(w.staging.discard).not.toHaveBeenCalled();
  });

  it('writes the same-sized file whose SHA-256 differs from the staged one [SPEC:RQC-14]', async () => {
    // Equal sizes are not enough: only the streamed hash against the local hash proves the bodies identical.
    const w = rangedWorld({ localContent: 'local body!' }); // 11 bytes, like REMOTE_BODY
    const outcome = await w.transfer.writeRemoteRanged(
      w.client, remote({ size: REMOTE_BODY.length }), 'rid', 'etag', summary(), expectPresent(await hashOf('local body!')), 'download',
    );
    expect(outcome).toBe('written');
    expect(w.staging.commit).toHaveBeenCalledTimes(1);
  });

  it('replaces a local file the user asked to overwrite without re-checking it [SPEC:RQC-14]', async () => {
    const w = rangedWorld({ localContent: 'edited meanwhile' });
    const outcome = await w.transfer.writeRemoteRanged(
      w.client, remote({ size: REMOTE_BODY.length }), 'rid', 'etag', summary(), EXPECT_OVERWRITE, 'download',
    );
    expect(outcome).toBe('written');
    expect(w.staging.commit).toHaveBeenCalledTimes(1);
  });

  it('records a conflict restore as remote-wins [SPEC:RQC-15]', async () => {
    const w = rangedWorld({ localContent: null });
    const outcome = await w.transfer.writeRemoteRanged(
      w.client, remote({ size: REMOTE_BODY.length }), 'rid', 'etag', summary(), EXPECT_ABSENT, 'conflict',
    );
    expect(outcome).toBe('written');
    expect(w.calls.history).toEqual(['remote-wins:note.md']);
  });

  it('takes the mtime from the stat after the write when the server gave none [SPEC:RQC-15]', async () => {
    const w = rangedWorld({ localContent: null });
    await w.transfer.writeRemoteRanged(
      w.client, remote({ size: REMOTE_BODY.length, lastModified: 0 }), 'rid', 'etag', summary(), EXPECT_ABSENT, 'download',
    );
    expect(w.fetchToStaging.mock.calls[0].slice(4, 6)).toEqual([undefined, undefined]);
    expect(w.calls.setFile[0].mtime).toBe(1234);
  });
});

describe('TransferService.writeRemoteRanged: identical', () => {
  it('writes nothing and converges the state when the streamed SHA-256 equals the local one [SPEC:RQC-14]', async () => {
    const align = doubles.fn(async (_c: IWebDAVClient, _r: RemoteFileInfo, _s?: unknown) => undefined);
    const w = rangedWorld({ localCtime: TIME_NEW }, { creationTime: { align } });
    align.mockImplementation(async () => { w.calls.order.push('align'); });
    const sameHash = await hashOf(LOCAL_BODY);
    w.fetched.next = { kind: 'staged', staging: w.staging as StagingWriter, sha256: sameHash, size: LOCAL_BODY.length };
    const r = remote({ size: LOCAL_BODY.length, creationTime: TIME_NEW });
    const s = summary();

    const outcome = await w.transfer.writeRemoteRanged(w.client, r, 'rid', 'etag', s, EXPECT_OVERWRITE, 'download');

    expect(outcome).toBe('identical');
    expect(w.staging.commit).not.toHaveBeenCalled();
    expect(w.staging.discard).toHaveBeenCalledTimes(1);
    expect(w.calls.wrote).toEqual([]);
    expect(s.downloadedCount).toBe(0);
    expect(w.calls.history).toEqual([]);
    expect(w.calls.setFile).toHaveLength(1);
    expect(w.calls.setFile[0]).toMatchObject({
      path: 'note.md', localHash: sameHash, remoteId: 'rid', idType: 'etag', size: LOCAL_BODY.length,
      mtime: 2000, remoteMtime: 2000, localMtime: 1234, localSize: LOCAL_BODY.length, isConflicted: false,
    });
    expect(w.calls.drops).toEqual(['note.md']);
    expect(align).toHaveBeenCalledWith(w.client, r, { size: LOCAL_BODY.length, mtime: 1234, ctime: TIME_NEW });
    expect(w.calls.order).toEqual(['setFile', 'align']);
  });

  it('converges even when the classification expected something else [SPEC:RQC-14]', async () => {
    // Identical content is never a reason to defer: the equality is proven by the hashes, not by the expectation.
    const w = rangedWorld();
    const sameHash = await hashOf(LOCAL_BODY);
    w.fetched.next = { kind: 'staged', staging: w.staging as StagingWriter, sha256: sameHash, size: LOCAL_BODY.length };
    const outcome = await w.transfer.writeRemoteRanged(
      w.client, remote({ size: LOCAL_BODY.length }), 'rid', 'etag', summary(), expectPresent('some-older-hash'), 'download',
    );
    expect(outcome).toBe('identical');
    expect(w.staging.commit).not.toHaveBeenCalled();
    expect(w.calls.retries).toEqual([]);
  });
});

describe('TransferService.writeRemoteRanged: deferred', () => {
  const base = { path: 'note.md', localHash: 'h', localMtime: 7, localSize: 9, remoteId: 'old', idType: 'etag' } as unknown as FileState;

  async function deferredCase(local: string | null, expected: Parameters<TransferService['writeRemoteRanged']>[5], context: 'download' | 'conflict' = 'download') {
    const w = rangedWorld({ localContent: local, base });
    const s = summary();
    const outcome = await w.transfer.writeRemoteRanged(w.client, remote({ size: REMOTE_BODY.length }), 'rid', 'etag', s, expected, context);
    return { w, s, outcome };
  }

  it.each([
    ['the user edited the file [SPEC:RQC-14]', 'edited body', async () => expectPresent(await hashOf(LOCAL_BODY))],
    ['the user deleted the file [SPEC:RQC-14]', null, async () => expectPresent(await hashOf(LOCAL_BODY))],
    ['a file appeared where there was none [SPEC:RQC-14]', LOCAL_BODY, async () => EXPECT_ABSENT],
  ])('discards the staged body and keeps the local state when %s', async (_name, local, expected) => {
    const { w, s, outcome } = await deferredCase(local, await expected());
    expect(outcome).toBe('deferred');
    expect(w.staging.commit).not.toHaveBeenCalled();
    expect(w.staging.discard).toHaveBeenCalledTimes(1);
    expect(w.calls.wrote).toEqual([]);
    expect(w.calls.retries).toEqual(['note.md']);
    expect(s.errorCount).toBe(0);
    expect(s.downloadedCount).toBe(0);
    expect(w.calls.history).toEqual([]);
    // Only the stat signature is dropped; the baseline hash and remote id stay so the next sync sees a local edit.
    expect(w.calls.setFile).toHaveLength(1);
    expect(w.calls.setFile[0]).toMatchObject({ localHash: 'h', remoteId: 'old', localMtime: undefined, localSize: undefined });
    expect(w.calls.drops).toEqual([]);
  });

  it('names the conflict path in the deferral log [SPEC:RQC-14]', async () => {
    const { w } = await deferredCase('edited body', expectPresent(await hashOf(LOCAL_BODY)), 'conflict');
    expect(w.calls.logs).toContain('conflict: deferred — "note.md" changed locally during the transfer → re-evaluated next sync');
  });
});

describe('TransferService.writeRemoteRanged: other results', () => {
  it('counts an unsupported result as a skip: no retry, no error, no state change', async () => {
    const w = rangedWorld();
    w.fetched.next = { kind: 'unsupported', reason: 'no-partial-response' };
    const s = summary();
    const outcome = await w.transfer.writeRemoteRanged(w.client, remote({ size: CEILING_BYTES + 5 }), 'rid', 'etag', s, EXPECT_OVERWRITE, 'download');
    expect(outcome).toBe('skipped');
    expect(s.ceilingSkippedPaths.has('note.md')).toBe(true);
    expect(s.oversizeSkippedPaths.size).toBe(0);
    expect(s.errorCount).toBe(0);
    expect(w.calls.logs).toContain(`request-limit: skipped download (${CEILING_BYTES + 5}B > ${CEILING_MB}MB, no-partial-response) → note.md`);
    expect(w.calls.retries).toEqual([]);
    expect(w.calls.setFile).toEqual([]);
    expect(w.calls.wrote).toEqual([]);
    expect(w.calls.history).toEqual([]);
    expect(w.staging.commit).not.toHaveBeenCalled();
  });

  it('reports the reason the transfer gave (weak-etag, unknown)', async () => {
    for (const reason of ['weak-etag', 'unknown'] as const) {
      const w = rangedWorld();
      w.fetched.next = { kind: 'unsupported', reason };
      const s = summary();
      await w.transfer.writeRemoteRanged(w.client, remote({ size: 20 }), 'rid', 'etag', s, EXPECT_OVERWRITE, 'download');
      expect(w.calls.logs).toContain(`request-limit: skipped download (20B > ${CEILING_MB}MB, ${reason}) → note.md`);
    }
  });

  it('retries a remote that changed during the transfer, without an error or a state change', async () => {
    const w = rangedWorld();
    w.fetched.next = { kind: 'remote-changed' };
    const s = summary();
    const outcome = await w.transfer.writeRemoteRanged(w.client, remote(), 'rid', 'etag', s, EXPECT_OVERWRITE, 'download');
    expect(outcome).toBe('remote-changed');
    expect(w.calls.logs).toContain('range: remote changed during the transfer → retry next sync note.md');
    expect(w.calls.retries).toEqual(['note.md']);
    expect(s.errorCount).toBe(0);
    expect(w.calls.setFile).toEqual([]);
    expect(w.calls.history).toEqual([]);
    expect(w.calls.wrote).toEqual([]);
  });

  it('records an integrity failure as an error and a retry, and never marks the file conflicted', async () => {
    const w = rangedWorld({ base: { path: 'note.md', isConflicted: false } as FileState });
    const failure = new RangedIntegrityError('checksum', 'note.md', 'expected abc, got def');
    w.fetched.next = failure;
    const s = summary();
    const outcome = await w.transfer.writeRemoteRanged(w.client, remote(), 'rid', 'etag', s, EXPECT_OVERWRITE, 'download');
    expect(outcome).toBe('failed');
    expect(s.errorCount).toBe(1);
    expect(s.errors[0]).toMatchObject({ path: 'note.md', message: failure.message });
    expect(w.calls.retries).toEqual(['note.md']);
    expect(w.calls.setFile).toEqual([]);
    expect(w.calls.wrote).toEqual([]);
    expect(w.staging.commit).not.toHaveBeenCalled();
  });

  it('rethrows a network error for the caller\'s existing retry, queuing nothing itself', async () => {
    const w = rangedWorld();
    const failure = new NetworkError(503, '', 'GET');
    w.fetched.next = failure;
    const s = summary();
    await expect(
      w.transfer.writeRemoteRanged(w.client, remote(), 'rid', 'etag', s, EXPECT_OVERWRITE, 'download'),
    ).rejects.toBe(failure);
    expect(s.errorCount).toBe(0);
    expect(w.calls.retries).toEqual([]);
    expect(w.calls.setFile).toEqual([]);
  });
});

describe('TransferService.writeRemoteRanged: a failing commit', () => {
  it('is recorded as an error and a retry in the conflict context, leaving the state untouched [SPEC:RQC-15]', async () => {
    const w = rangedWorld({ localContent: null });
    w.staging.commit.mockRejectedValue(new Error('write-back verification failed for note.md: expected 11 bytes, found none'));
    const s = summary();
    const outcome = await w.transfer.writeRemoteRanged(w.client, remote({ size: REMOTE_BODY.length }), 'rid', 'etag', s, EXPECT_ABSENT, 'conflict');
    expect(outcome).toBe('failed');
    expect(s.errorCount).toBe(1);
    expect(s.errors[0].message).toContain('write-back verification failed');
    expect(w.calls.retries).toEqual(['note.md']);
    expect(w.calls.setFile).toEqual([]);
    expect(s.downloadedCount).toBe(0);
    expect(w.calls.history).toEqual(['error:note.md']);
    // A failed commit owns its temp file (it may be the only copy once the target was removed): never discard it here.
    expect(w.staging.discard).not.toHaveBeenCalled();
  });

  it('is thrown again in the download context, with nothing recorded [SPEC:RQC-15]', async () => {
    const w = rangedWorld({ localContent: null });
    const failure = new Error('write-back verification failed for note.md: expected 11 bytes, found none');
    w.staging.commit.mockRejectedValue(failure);
    const s = summary();
    await expect(
      w.transfer.writeRemoteRanged(w.client, remote({ size: REMOTE_BODY.length }), 'rid', 'etag', s, EXPECT_ABSENT, 'download'),
    ).rejects.toBe(failure);
    expect(s.errorCount).toBe(0);
    expect(w.calls.retries).toEqual([]);
    expect(w.calls.setFile).toEqual([]);
    expect(s.downloadedCount).toBe(0);
    expect(w.calls.history).toEqual([]);
    expect(w.staging.discard).not.toHaveBeenCalled();
  });
});

describe('TransferService.writeRemoteRanged: cleanup of an unexpected failure before the commit', () => {
  it('discards the staging file when reading the local file throws, and rethrows', async () => {
    const w = rangedWorld();
    const failure = new Error('read failed');
    // The local file has the remote size, so the identical-body test needs its bytes.
    w.deps.localAdapter.readBinary = async () => { throw failure; };
    await expect(
      w.transfer.writeRemoteRanged(w.client, remote({ size: LOCAL_BODY.length }), 'rid', 'etag', summary(), EXPECT_OVERWRITE, 'download'),
    ).rejects.toBe(failure);
    expect(w.staging.discard).toHaveBeenCalledTimes(1);
    expect(w.staging.commit).not.toHaveBeenCalled();
  });
});

describe('TransferService.downloadFile records the outcome of each guard', () => {
  const logged = () => {
    const lines: string[] = [];
    return { lines, logger: { log: async (m: string) => { lines.push(m); } } };
  };

  it('logs the refusal of an anomalous body with both sizes', async () => {
    const { lines, logger } = logged();
    const { transfer, client } = build({ remoteBody: new ArrayBuffer(0) }, { logger });
    await transfer.downloadFile(client, remote({ size: 20 }), 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(lines).toEqual(['download: REFUSED anomalous remote (size 20\u22600) \u2192 kept local, queued retry \u2192 note.md']);
  });

  it('converges an identical body with the local mtime, a merge base and a log line when the server gave no mtime', async () => {
    const { lines, logger } = logged();
    const body = new TextEncoder().encode('same').buffer;
    const { transfer, client, calls } = build({ remoteBody: body, localContent: 'same' }, { logger });
    await transfer.downloadFile(client, remote({ size: body.byteLength, lastModified: 0 }), 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(calls.setFile[0].mtime).toBe(1234);
    expect(calls.mergeBase).toEqual(['note.md']);
    expect(lines).toEqual(['download: body identical to the local file \u2192 state converged, no write \u2192 note.md']);
  });

  it('records the mtime of the written file when the server gave none', async () => {
    const { transfer, client, calls } = build();
    await transfer.downloadFile(client, remote({ lastModified: 0 }), 'rid', 'etag', summary(), EXPECT_OVERWRITE);
    expect(calls.setFile[0].mtime).toBe(1234);
  });
});
