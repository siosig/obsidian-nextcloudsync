// Direct tests for MirrorService.
//
// MIR-* stays with the engine-level suites; only the CTE-5, MIR-7 and MIR-8 cases below carry a tag.
//
// Mirror is a one-way reset, so the thing worth pinning is what it refuses to do. A plan that could
// not be built reliably must produce ZERO deletions — never "the server listed nothing, so delete
// everything" — and the apply step must leave the state DB in a shape where the next ordinary sync
// sees no difference, or the reset simply undoes itself.
import { describe, it, expect, doubles } from '../../../testkit';
import { MirrorService, MirrorDeps } from '../../../../src/sync/mirror/MirrorService';
import { SyncJournal } from '../../../../src/sync/session/SyncJournal';
import { MergeBaseRecorder } from '../../../../src/sync/session/MergeBaseRecorder';
import { noopPluginSession } from '../../support/pluginPorts';
import { TransferService } from '../../../../src/sync/transfer/TransferService';
import { DeletionService } from '../../../../src/sync/deletion/DeletionService';
import { LocalScanner } from '../../../../src/sync/scan/LocalScanner';
import { RemoteListingSource } from '../../../../src/sync/scan/RemoteListingSource';
import { MirrorPlan } from '../../../../src/sync/mirrorPlan';
import { DirState, FileState, RemoteDirInfo, RemoteFileInfo, SyncSessionSummary } from '../../../../src/types';
import { IWebDAVClient } from '../../../../src/network/IWebDAVClient';
import { sha256 } from '../../../../src/util/hash';
import { createMemoryCrashGuard } from '../../../../src/sync/session/CrashGuard';
import { classifyDirectories } from '../../../../src/sync/directory/classify';
import { localFolderSet } from '../../../../src/sync/scan/localPresence';
import { CERT_TRUST_FAQ_TITLE, withCertTrustGuidance } from '../../../../src/network/certTrust';
import { rootListing } from '../../support/rootListing';
import { makeAliasingDisk, SOFT_HYPHEN } from '../../support/aliasingDisk';

const remote = (path: string, over: Partial<RemoteFileInfo> = {}): RemoteFileInfo => ({
  path, fileId: `fid-${path}`, checksum: null, etag: '"e"', size: 10, lastModified: 1000, ...over,
});

function plan(over: Partial<MirrorPlan> = {}): MirrorPlan {
  return {
    ok: true, reason: undefined, skipCount: 0,
    downloads: [], deleteFiles: [], deleteDirs: [], remoteFiles: [],
    skipped: [], remoteDirs: [], createDirs: [],
    ...over,
  } as MirrorPlan;
}

const fstate = (path: string, localHash = 'h'): FileState => ({
  path, localHash, remoteId: 'r', idType: 'etag', size: 10, mtime: 1000,
  remoteFileId: null, isConflicted: false,
});

function build(over: Partial<MirrorDeps> = {}, tracked: FileState[] = []) {
  const calls = {
    downloaded: [] as string[],
    // The expectation (sixth argument) each download was started with.
    expectations: [] as unknown[],
    deleted: [] as string[],
    setFile: [] as string[],
    recorded: [] as FileState[],
    deleteFile: [] as string[],
    deleteDir: [] as string[],
    droppedBase: [] as string[],
    status: [] as string[],
    progress: [] as Array<[number, number]>,
    complete: [] as Array<number[]>,
    persisted: 0,
  };
  let processed = 0;
  let total = 0;

  const client = {
    getFiles: async () => [] as RemoteFileInfo[],
    recalcChecksum: async () => null,
    getDirectories: async () => [],
  } as unknown as IWebDAVClient;

  const deps: MirrorDeps = {
    app: {
      vault: { getAllFolders: () => [], adapter: { mkdir: async () => undefined, exists: async () => false } },
    } as unknown as MirrorDeps['app'],
    localAdapter: {
      stat: async () => ({ size: 10, mtime: 1000 }),
      readBinary: async () => new ArrayBuffer(10),
    } as unknown as MirrorDeps['localAdapter'],
    stateDB: {
      getFile: (p: string) => tracked.find((f) => f.path === p),
      setFile: (f: FileState) => { calls.setFile.push(f.path); calls.recorded.push(f); },
      getAllFiles: () => tracked,
      deleteFile: (p: string) => { calls.deleteFile.push(p); },
      deleteDir: (p: string) => { calls.deleteDir.push(p); },
      getAllDirs: () => [],
      getDir: () => undefined,
      setDir: () => { /* noop */ },
      setRemoteRootEtag: () => { /* noop */ },
      setSyncToken: () => { /* noop */ },
    } as unknown as MirrorDeps['stateDB'],
    statusBar: {
      setStatus: (s: string) => { calls.status.push(s); },
      setProgress: (d: number, t: number) => { calls.progress.push([d, t]); },
      setSyncComplete: (...a: number[]) => { calls.complete.push(a); },
    } as unknown as MirrorDeps['statusBar'],
    journal: new SyncJournal({}),
    mergeBase: {
      record: () => { /* noop */ },
      recordBytes: () => { /* noop */ },
      drop: (p: string) => { calls.droppedBase.push(p); },
    } as unknown as MergeBaseRecorder,
    plugins: noopPluginSession,
    transfer: {
      downloadFile: async (
        _c: IWebDAVClient, r: RemoteFileInfo, _id: string, _t: string, s: SyncSessionSummary, expected: unknown,
      ) => { calls.downloaded.push(r.path); calls.expectations.push(expected); s.downloadedCount++; },
    } as unknown as TransferService,
    deletion: {
      processRemoteDeletion: async (p: string, s: SyncSessionSummary) => {
        calls.deleted.push(p); s.downloadedCount++;
        return { status: 'deleted' as const };
      },
    } as unknown as DeletionService,
    localScanner: { collectLocalStats: async () => { /* noop */ } } as unknown as LocalScanner,
    remoteListing: { resolveRemoteChecksums: async () => { /* noop */ } } as unknown as RemoteListingSource,
    progress: {
      begin: (t: number) => { processed = 0; total = t; },
      tick: () => { processed = Math.min(processed + 1, total); return processed; },
    },
    oversizeSkips: { sessionFinished: doubles.fn() },
    enumerateIncludedConfigPaths: async () => [],
    isSystemExcluded: () => false,
    connect: async () => client,
    persist: async () => { calls.persisted++; },
    ...over,
  };

  return { mirror: new MirrorService(deps), client, calls, ticks: () => processed };
}

describe('MirrorService.applyRemoteMirror — the refusal gate', () => {
  it('does nothing at all when the plan is not ok', async () => {
    const { mirror, client, calls } = build();
    const result = await mirror.applyRemoteMirror(
      client, plan({ ok: false, reason: 'listing failed', deleteFiles: ['a.md'], downloads: [remote('b.md')] }),
    );
    expect(calls.deleted).toEqual([]);
    expect(calls.downloaded).toEqual([]);
    expect(result).toEqual({ downloaded: 0, deleted: 0, skipped: 0, createdDirs: 0, errors: [], pluginsNeedingRestart: [] });
  });

  it('reports the plan\'s skip count even on the refusal path', async () => {
    const { mirror, client } = build();
    const result = await mirror.applyRemoteMirror(client, plan({ ok: false, skipCount: 7 }));
    expect(result.skipped).toBe(7);
  });
});

describe('MirrorService.applyRemoteMirror — applying the plan', () => {
  it('downloads, deletes files, then deletes folders', async () => {
    const { mirror, client, calls } = build();
    const result = await mirror.applyRemoteMirror(client, plan({
      downloads: [remote('a.md')], deleteFiles: ['old.md'], deleteDirs: ['OldDir'],
      remoteFiles: [remote('a.md')],
    }));
    expect(calls.downloaded).toEqual(['a.md']);
    expect(calls.deleted).toEqual(['old.md', 'OldDir']);
    // Dropping the directory's tracking lives in processRemoteDeletion (which also forgets the subtree under it);
    // it is stubbed here, so nothing lands on deleteDir.
    expect(calls.deleteDir).toEqual([]);
    expect(result).toMatchObject({ downloaded: 1, deleted: 2 });
  });

  it('isolates a per-path failure instead of abandoning the rest', async () => {
    const { mirror, client, calls } = build({
      transfer: {
        downloadFile: async (_c: IWebDAVClient, r: RemoteFileInfo) => {
          if (r.path === 'bad.md') throw new Error('boom');
          calls.downloaded.push(r.path);
        },
      } as unknown as TransferService,
    });
    const result = await mirror.applyRemoteMirror(client, plan({
      downloads: [remote('ok.md'), remote('bad.md')],
    }));
    expect(calls.downloaded).toEqual(['ok.md']);
    expect(result.errors).toEqual([{ path: 'bad.md', message: 'boom' }]);
  });

  it('counts a download only when the transfer actually reported one', async () => {
    // The size guard returns without downloading; that must not be counted as a success.
    const { mirror, client } = build({
      transfer: { downloadFile: async () => { /* skipped by the size guard */ } } as unknown as TransferService,
    });
    const result = await mirror.applyRemoteMirror(client, plan({ downloads: [remote('huge.bin')] }));
    expect(result.downloaded).toBe(0);
  });
});

describe('[SPEC:ETG-8] mirror downloads overwrite without a re-check', () => {
  // docs/spec.md §5.3b: mirror is an explicit "replace the local copy" command, so the local content is not re-checked.
  it('starts every download with an overwrite expectation', async () => {
    const { mirror, client, calls } = build();
    await mirror.applyRemoteMirror(client, plan({
      downloads: [remote('a.md'), remote('b.md')], remoteFiles: [remote('a.md'), remote('b.md')],
    }));
    expect(calls.downloaded.slice().sort()).toEqual(['a.md', 'b.md']);
    expect(calls.expectations).toEqual([{ kind: 'overwrite' }, { kind: 'overwrite' }]);
  });
});

describe('MirrorService.applyRemoteMirror — progress reporting', () => {
  it('opens with syncing, ticks per item, and closes with a result', async () => {
    const { mirror, client, calls } = build();
    await mirror.applyRemoteMirror(client, plan({ deleteFiles: ['gone.md'] }));
    expect(calls.status).toEqual(['syncing']);
    expect(calls.progress[0]).toEqual([0, 1]);
    expect(calls.complete).toHaveLength(1);
  });

  it('advances the progress even when no onProgress callback is supplied', async () => {
    // Regression guard: folding the tick into `onProgress?.(...)` makes it conditional on the
    // callback existing, because optional chaining does not evaluate its arguments when the callee
    // is nullish. The status bar then silently stops moving for every caller that passes none.
    const { mirror, client, ticks } = build();
    await mirror.applyRemoteMirror(client, plan({
      downloads: [remote('a.md')], deleteFiles: ['b.md'],
    }));
    expect(ticks()).toBe(2);
  });

  it('reports the same counts to the callback as to the status bar', async () => {
    const seen: Array<[number, number]> = [];
    const { mirror, client } = build();
    await mirror.applyRemoteMirror(
      client, plan({ deleteFiles: ['a.md', 'b.md'] }), (d, t) => seen.push([d, t]),
    );
    expect(seen).toEqual([[0, 2], [1, 2], [2, 2]]);
  });

  it('does not open a progress range when there is nothing to do', async () => {
    const { mirror, client, calls } = build();
    await mirror.applyRemoteMirror(client, plan());
    expect(calls.progress).toEqual([]); // no setProgress(0, 0)
    expect(calls.complete).toHaveLength(1); // but the surface is still closed
  });
});

describe('MirrorService.applyRemoteMirror — converging the state DB', () => {
  it('tracks a skipped file so the next sync does not misread it as a conflict', async () => {
    // Skipped = content already matched, so downloadFile never ran and never recorded it.
    const { mirror, client, calls } = build();
    await mirror.applyRemoteMirror(client, plan({
      skipCount: 1, downloads: [], remoteFiles: [remote('same.md', { checksum: 'abc' })],
      skipped: [{ path: 'same.md', size: 10, mtime: 1000 }],
    }));
    expect(calls.setFile).toEqual(['same.md']);
  });

  it('does not re-record a file the download already tracked', async () => {
    const { mirror, client, calls } = build();
    const r = remote('new.md');
    await mirror.applyRemoteMirror(client, plan({ downloads: [r], remoteFiles: [r] }));
    expect(calls.setFile).toEqual([]);
  });

  it('drops a tracked file the remote no longer has, along with its merge base', async () => {
    const { mirror, client, calls } = build({}, [fstate('stale.md')]);
    await mirror.applyRemoteMirror(client, plan({ remoteFiles: [] }));
    expect(calls.deleteFile).toEqual(['stale.md']);
    expect(calls.droppedBase).toEqual(['stale.md']);
  });

  it('leaves excluded paths alone on both convergence passes', async () => {
    const { mirror, client, calls } = build(
      { isSystemExcluded: (p) => p.startsWith('.obsidian/') },
      [fstate('.obsidian/workspace.json')],
    );
    await mirror.applyRemoteMirror(client, plan({
      remoteFiles: [remote('.obsidian/other.json'), remote('a.md')],
      skipped: [{ path: 'a.md', size: 10, mtime: 1000 }],
    }));
    expect(calls.deleteFile).toEqual([]);            // not dropped
    expect(calls.setFile).toEqual(['a.md']);          // not tracked
  });

  it('forces a real full scan next sync', async () => {
    const rootEtag: Array<string | null> = [];
    const tokens: string[] = [];
    const { mirror, client } = build({
      stateDB: {
        getFile: () => undefined,
        setFile: () => { /* noop */ },
        getAllFiles: () => [],
        deleteFile: () => { /* noop */ },
        deleteDir: () => { /* noop */ },
        getAllDirs: () => [],
        getDir: () => undefined,
        setDir: () => { /* noop */ },
        setRemoteRootEtag: (e: string | null) => rootEtag.push(e),
        setSyncToken: (t: string) => tokens.push(t),
      } as unknown as MirrorDeps['stateDB'],
    });
    await mirror.applyRemoteMirror(client, plan());
    expect(rootEtag).toEqual([null]);
    expect(tokens).toEqual(['']);
  });
});

describe('MirrorService.applyRemoteMirror — failures, leftovers and the end of the run', () => {
  const present = {
    vault: { getAllFolders: () => [], adapter: { mkdir: async () => undefined, exists: async () => true } },
  } as unknown as MirrorDeps['app'];

  it('counts downloads, file deletions and folder deletions in the progress total', async () => {
    const seen: Array<[number, number]> = [];
    const { mirror, client } = build();
    await mirror.applyRemoteMirror(
      client, plan({ downloads: [remote('a.md')], deleteFiles: ['b.md'], deleteDirs: ['C'] }), (d, t) => seen.push([d, t]),
    );
    expect(seen).toEqual([[0, 3], [1, 3], [2, 3], [3, 3]]);
  });

  it('reports a deletion that threw, carries on with the next one, and closes with the error count', async () => {
    const attempted: string[] = [];
    const sessionFinished = doubles.fn();
    const { mirror, client, calls, ticks } = build({
      app: present,
      deletion: {
        processRemoteDeletion: async (p: string) => {
          attempted.push(p);
          if (p === 'locked.md') throw new Error('EPERM');
          return { status: 'deleted' as const };
        },
      } as unknown as DeletionService,
      oversizeSkips: { sessionFinished },
    });
    const result = await mirror.applyRemoteMirror(client, plan({ deleteFiles: ['locked.md', 'gone.md'] }));
    expect(attempted).toEqual(['locked.md', 'gone.md']);
    expect(result.errors).toEqual([{ path: 'locked.md', message: 'EPERM' }]);
    expect(result.deleted).toBe(1);
    expect(ticks()).toBe(2);
    expect(calls.complete).toEqual([[0, 0, 0, 1]]);
    expect(sessionFinished.mock.calls[0][0]).toMatchObject({ errorCount: 1 });
  });

  it('never deletes an excluded path even when the plan lists it', async () => {
    const { mirror, client, calls } = build({ isSystemExcluded: (p) => p.startsWith('.obsidian/') });
    const result = await mirror.applyRemoteMirror(client, plan({ deleteFiles: ['.obsidian/app.json', 'old.md'] }));
    expect(calls.deleted).toEqual(['old.md']);
    expect(result.deleted).toBe(1);
  });

  it('does not track a leftover file that vanished before it could be stat-ed', async () => {
    const { mirror, client, calls } = build({
      app: present,
      localAdapter: { stat: async () => null, readBinary: async () => new ArrayBuffer(0) } as unknown as MirrorDeps['localAdapter'],
      deletion: {
        processRemoteDeletion: async () => ({ status: 'failed' as const, message: 'locked' }),
      } as unknown as DeletionService,
    }, [fstate('left.md')]);
    await mirror.applyRemoteMirror(client, plan({ deleteFiles: ['left.md'] }));
    expect(calls.setFile).toEqual([]);
    expect(calls.deleteFile).toEqual([]);
  });

  it('still saves the state when applying throws partway', async () => {
    const { mirror, client, calls } = build({
      plugins: { ...noopPluginSession, prepare: async () => { throw new Error('catalog'); } },
    });
    await expect(mirror.applyRemoteMirror(client, plan({ deleteFiles: ['a.md'] }))).rejects.toThrow('catalog');
    expect(calls.persisted).toBe(1);
    expect(calls.deleted).toEqual([]);
  });

  it('does not treat a downloaded file as a skipped one', async () => {
    const log = doubles.fn(async (_message: string) => undefined);
    const stat = doubles.fn(async () => ({ size: 10, mtime: 1000 }));
    const { mirror, client } = build({
      logger: { log } as unknown as MirrorDeps['logger'],
      localAdapter: { stat, readBinary: async () => new ArrayBuffer(10) } as unknown as MirrorDeps['localAdapter'],
    });
    await mirror.applyRemoteMirror(client, plan({ downloads: [remote('new.md')], remoteFiles: [remote('new.md')] }));
    expect(stat).not.toHaveBeenCalled();
    expect(log.mock.calls.filter((c) => c[0].includes('changed locally'))).toEqual([]);
  });

  it.each<[string, { size: number; mtime: number }]>([
    ['only the size', { size: 11, mtime: 1000 }],
    ['only the mtime', { size: 10, mtime: 1001 }],
  ])('leaves a skipped file for the next sync when %s differs from the plan', async (_label, now) => {
    const { mirror, client, calls } = build({
      localAdapter: { stat: async () => now, readBinary: async () => new ArrayBuffer(10) } as unknown as MirrorDeps['localAdapter'],
    });
    await mirror.applyRemoteMirror(client, plan({
      remoteFiles: [remote('same.md')], skipped: [{ path: 'same.md', size: 10, mtime: 1000 }],
    }));
    expect(calls.setFile).toEqual([]);
  });

  it.each<[string, Partial<RemoteFileInfo>, Partial<FileState>]>([
    ['the etag when there is no checksum', {}, { remoteId: '"e"', idType: 'etag', localHash: '"e"' }],
    ['the size when there is neither checksum nor etag', { etag: null }, { remoteId: '10', idType: 'size' }],
  ])('tracks a skipped file under %s', async (_label, over, expected) => {
    const { mirror, client, calls } = build();
    await mirror.applyRemoteMirror(client, plan({
      remoteFiles: [remote('same.md', over)], skipped: [{ path: 'same.md', size: 10, mtime: 1000 }],
    }));
    expect(calls.recorded[0]).toMatchObject(expected);
  });

  it('keeps the tracked hash and mtime when the server sends neither checksum nor time', async () => {
    const { mirror, client, calls } = build({}, [{ ...fstate('same.md', 'kept-hash'), mtime: 777 }]);
    await mirror.applyRemoteMirror(client, plan({
      remoteFiles: [remote('same.md', { lastModified: 0 })], skipped: [{ path: 'same.md', size: 10, mtime: 1000 }],
    }));
    expect(calls.recorded[0]).toMatchObject({ localHash: 'kept-hash', mtime: 777 });
  });

  it('tracks a folder that only the config walk after the changes reports', async () => {
    const setDir: string[] = [];
    const { mirror, client } = build({
      stateDB: {
        getFile: () => undefined,
        setFile: () => { /* noop */ },
        getAllFiles: () => [],
        deleteFile: () => { /* noop */ },
        deleteDir: () => { /* noop */ },
        getAllDirs: () => [],
        getDir: () => undefined,
        setDir: (d: DirState) => { setDir.push(d.path); },
        setRemoteRootEtag: () => { /* noop */ },
        setSyncToken: () => { /* noop */ },
      } as unknown as MirrorDeps['stateDB'],
      enumerateIncludedConfigPaths: async (dirsOut?: Set<string>) => { dirsOut?.add('.obsidian/snippets'); return []; },
    });
    await mirror.applyRemoteMirror(client, plan({
      remoteDirs: [{ path: '.obsidian/snippets', fileId: 'd', etag: null, lastModified: 0 }],
    }));
    expect(setDir).toEqual(['.obsidian/snippets']);
  });
});

describe('[SPEC:ETG-3] mirror records pre-read signatures', () => {
  it('records the signature of the stat taken for the plan check, not a later re-stat', async () => {
    // The first stat is the one that matched the plan; any further stat would describe a file that may have moved on.
    const stat = doubles.fn()
      .mockResolvedValueOnce({ size: 10, mtime: 1000 })
      .mockResolvedValue({ size: 99, mtime: 2000 });
    const { mirror, client, calls } = build({
      localAdapter: { stat, readBinary: async () => new ArrayBuffer(10) } as unknown as MirrorDeps['localAdapter'],
    });
    await mirror.applyRemoteMirror(client, plan({
      skipCount: 1, remoteFiles: [remote('same.md', { checksum: 'abc', lastModified: 4242 })],
      skipped: [{ path: 'same.md', size: 10, mtime: 1000 }],
    }));
    expect(calls.recorded).toHaveLength(1);
    expect(calls.recorded[0]).toMatchObject({ path: 'same.md', localMtime: 1000, localSize: 10, remoteMtime: 4242 });
    // One stat per tracked file: the plan check doubles as the signature source (the old re-stat is gone).
    expect(stat).toHaveBeenCalledTimes(1);
  });

  it('records a leftover file with the signature taken before its bytes were read', async () => {
    // The file is saved again right after readBinary returns: the signature must still be the pre-read one.
    const bytes = new TextEncoder().encode('left over').buffer as ArrayBuffer;
    let mtime = 555;
    const stat = doubles.fn(async () => ({ size: 7, mtime }));
    const readBinary = doubles.fn(async () => { const out = bytes; mtime = 9999; return out; });
    const { mirror, client, calls } = build({
      localAdapter: { stat, readBinary } as unknown as MirrorDeps['localAdapter'],
      app: {
        vault: { getAllFolders: () => [], adapter: { mkdir: async () => undefined, exists: async () => true } },
      } as unknown as MirrorDeps['app'],
      deletion: {
        processRemoteDeletion: async () => ({ status: 'failed' as const, message: 'locked' }),
      } as unknown as DeletionService,
    }, [fstate('left.md')]);
    await mirror.applyRemoteMirror(client, plan({ deleteFiles: ['left.md'] }));
    expect(calls.recorded).toHaveLength(1);
    expect(calls.recorded[0]).toMatchObject({
      path: 'left.md', localHash: await sha256(bytes), localMtime: 555, localSize: 7,
    });
    expect(stat).toHaveBeenCalledTimes(1);
  });
});

describe('MirrorService.planRemoteMirror — a plan that cannot be trusted deletes nothing', () => {
  it('returns an unusable plan when the connection fails', async () => {
    const { mirror } = build({ connect: async () => { throw new Error('offline'); } });
    const p = await mirror.planRemoteMirror();
    expect(p.ok).toBe(false);
    expect(p.reason).toContain('offline');
    expect(p.deleteFiles).toEqual([]);
    expect(p.deleteDirs).toEqual([]);
  });

  it('[SPEC:CTE-5] returns an unusable plan whose reason carries the certificate guidance', async () => {
    const err = withCertTrustGuidance(new Error('net::ERR_CERT_AUTHORITY_INVALID')) as Error;
    expect(err.message).toContain(CERT_TRUST_FAQ_TITLE);
    const { mirror } = build({ connect: async () => { throw err; } });
    const p = await mirror.planRemoteMirror();
    expect(p.ok).toBe(false);
    expect(p.reason).toBe(`Not connected to the server: ${err.message}`);
    expect(p.deleteFiles).toEqual([]);
    expect(p.deleteDirs).toEqual([]);
  });

  it('returns an unusable plan when the remote listing fails', async () => {
    const { mirror } = build({
      connect: async () => ({ getFiles: async () => { throw new Error('PROPFIND 500'); } }) as unknown as IWebDAVClient,
    });
    const p = await mirror.planRemoteMirror();
    expect(p.ok).toBe(false);
    expect(p.reason).toContain('PROPFIND 500');
    expect(p.deleteFiles).toEqual([]);
  });

  it('reports each phase as it goes so a long plan is not a frozen dialog', async () => {
    const phases: string[] = [];
    const { mirror } = build();
    await mirror.planRemoteMirror((label) => phases.push(label));
    expect(phases[0]).toMatch(/Connecting/);
    expect(phases).toContain('Reading the remote file list…');
    expect(phases[phases.length - 1]).toMatch(/local files/);
  });

  it('injects the enabled config-sync paths into the local side', async () => {
    const { mirror } = build({ enumerateIncludedConfigPaths: async () => ['.obsidian/bookmarks.json'] });
    const p = await mirror.planRemoteMirror();
    // Nothing remote, so the config path is local-only ⇒ a deletion candidate.
    expect(p.deleteFiles).toContain('.obsidian/bookmarks.json');
  });

  it('only hashes a local file when the remote carries a checksum to compare against', async () => {
    let reads = 0;
    const { mirror } = build({
      localAdapter: {
        stat: async () => ({ size: 10, mtime: 1000 }),
        readBinary: async () => { reads++; return new ArrayBuffer(10); },
      } as unknown as MirrorDeps['localAdapter'],
      enumerateIncludedConfigPaths: async () => ['a.md'],
      connect: async () => ({
        getFiles: async () => [remote('a.md', { checksum: null })],
        recalcChecksum: async () => null,
      }) as unknown as IWebDAVClient,
    });
    await mirror.planRemoteMirror();
    expect(reads).toBe(0); // remote has no checksum ⇒ hashing would be wasted I/O
  });
});

// Folders that Obsidian keeps out of its vault index (a dot-prefixed segment) are judged by the disk walk, so the
// mirror reads the same local folder set as an ordinary sync (docs/spec.md §14). The world below is a disk of
// folders, the server's folders and the tracked folders, with the real DeletionService over a DataAdapter that
// answers for every path.
describe('[SPEC:MIR-7][SPEC:MIR-8] mirror and the folders outside the vault index', () => {
  const ARCHIVE = '.archive';
  const SKILLS = '.archive/skills';
  const LOCAL_ONLY = '.archive/local-only';
  const withAncestors = (path: string): string[] => {
    const parts = path.split('/');
    return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  };

  interface World {
    // Folders on the disk (ancestors are added) and on the server, and the folders the state DB tracks.
    disk: string[];
    server: string[];
    tracked: string[];
    // Paths whose removal fails or does not take effect, or whose stat cannot be answered.
    trashThrows?: string[];
    stillThereAfterTrash?: string[];
    statThrows?: string[];
  }

  function dotWorld(w: World) {
    const disk = new Set(w.disk.flatMap(withAncestors));
    const tracked = new Map<string, DirState>(w.tracked.flatMap(withAncestors).map((p) => [p, { path: p, remoteFileId: `did-${p}` }]));
    const serverDirs: RemoteDirInfo[] = w.server.flatMap(withAncestors)
      .filter((p, i, all) => all.indexOf(p) === i)
      .map((path) => ({ path, fileId: `did-${path}`, etag: null, lastModified: 1000 }));
    const trashThrows = new Set(w.trashThrows ?? []);
    const stillThere = new Set(w.stillThereAfterTrash ?? []);
    const statThrows = new Set(w.statThrows ?? []);
    const removeSubtree = (path: string): void => {
      for (const p of [...disk]) if (p === path || p.startsWith(`${path}/`)) disk.delete(p);
    };
    const trash = async (path: string): Promise<boolean> => {
      if (trashThrows.has(path)) throw new Error('trash refused');
      if (!stillThere.has(path)) removeSubtree(path);
      return true;
    };
    const adapter = {
      stat: doubles.fn(async (p: string) => {
        if (statThrows.has(p)) throw new Error('EIO: i/o error');
        return disk.has(p) ? { type: 'folder' as const, ctime: 1, mtime: 1, size: 0 } : null;
      }),
      exists: doubles.fn(async (p: string) => disk.has(p)),
      list: doubles.fn(async () => rootListing([], disk)),
      mkdir: doubles.fn(async (p: string) => { for (const a of withAncestors(p)) disk.add(a); }),
      trashSystem: doubles.fn(trash),
      trashLocal: doubles.fn(async (p: string) => { await trash(p); }),
      rmdir: doubles.fn(async (p: string) => { removeSubtree(p); }),
      remove: doubles.fn(async (p: string) => { removeSubtree(p); }),
    };
    // Obsidian's vault index never lists a path with a dot-prefixed segment.
    const vault = {
      configDir: '.obsidian',
      adapter,
      getAllFolders: () => [],
      getAbstractFileByPath: () => null,
      getConfig: (key: string) => (key === 'trashOption' ? 'system' : undefined),
    };
    const app = { vault, fileManager: { trashFile: doubles.fn() } } as unknown as MirrorDeps['app'];
    const calls = { setDir: [] as string[], deleteDir: [] as string[] };
    const stateDB = {
      getFile: () => undefined,
      setFile: () => { /* noop */ },
      getAllFiles: () => [],
      deleteFile: () => { /* noop */ },
      deleteDir: (p: string) => { calls.deleteDir.push(p); tracked.delete(p); },
      getAllDirs: () => [...tracked.values()],
      getDir: (p: string) => tracked.get(p),
      setDir: (d: DirState) => { calls.setDir.push(d.path); tracked.set(d.path, d); },
      setRemoteRootEtag: () => { /* noop */ },
      setSyncToken: () => { /* noop */ },
    } as unknown as MirrorDeps['stateDB'];
    const journal = new SyncJournal({});
    const mergeBase = { record: () => { /* noop */ }, recordBytes: () => { /* noop */ }, drop: () => { /* noop */ } } as unknown as MergeBaseRecorder;
    const deletion = new DeletionService({
      app, stateDB: stateDB as never, journal, mergeBase, transfer: {} as unknown as TransferService,
      isSystemExcluded: () => false, dropCleanSnapshot: () => { /* noop */ }, markOwnEvent: () => { /* noop */ },
      crashGuard: createMemoryCrashGuard(), maxRequestSizeMB: () => 100,
    });
    // The disk walk: it reports every folder on the disk, which is how an unindexed folder becomes visible.
    const collectLocalStats = doubles.fn(async (_out: unknown, dirsOut?: Set<string>) => {
      for (const dir of disk) dirsOut?.add(dir);
    });
    const enumerateIncludedConfigPaths = doubles.fn(async (_dirsOut?: Set<string>): Promise<string[]> => []);
    const client = {
      getFiles: async () => [] as RemoteFileInfo[],
      getDirectories: async () => serverDirs,
      recalcChecksum: async () => null,
    } as unknown as IWebDAVClient;
    const env = build({
      app, stateDB, journal, mergeBase, deletion,
      localScanner: { collectLocalStats } as unknown as LocalScanner,
      enumerateIncludedConfigPaths,
      connect: async () => client,
    });
    // What a following complete sync would judge: the disk walk's folders plus the index, against the server and State.
    const nextSyncDeletions = async (): Promise<string[]> => {
      const walked = new Set<string>();
      await collectLocalStats(new Map(), walked);
      const remoteMap = new Map(serverDirs.map((d) => [d.path, d] as const));
      return classifyDirectories(remoteMap, localFolderSet(app.vault, walked), new Map(tracked), () => false).deleteRemote;
    };
    return {
      ...env, client, adapter, disk, tracked, calls, collectLocalStats, enumerateIncludedConfigPaths, nextSyncDeletions,
    };
  }

  it('[SPEC:MIR-7] a dot folder present on both sides is neither created nor deleted by the plan, keeps its tracking, and is no deletion candidate afterwards', async () => {
    const world = dotWorld({ disk: [SKILLS], server: [SKILLS], tracked: [SKILLS] });

    const plan = await world.mirror.planRemoteMirror();

    expect(plan.ok).toBe(true);
    expect(plan.createDirs).toEqual([]);
    expect(plan.deleteDirs).toEqual([]);
    // The disk walk's folders go to the scanner and the config enumeration alike, into one shared set.
    expect(world.collectLocalStats).toHaveBeenCalledTimes(1);
    const walked = world.collectLocalStats.mock.calls[0][1];
    expect(walked).toBeInstanceOf(Set);
    expect(world.enumerateIncludedConfigPaths.mock.calls[0][0]).toBe(walked);

    const result = await world.mirror.applyRemoteMirror(world.client, plan);

    expect(result.errors).toEqual([]);
    expect(result.deleted).toBe(0);
    expect(result.createdDirs).toBe(0);
    expect(world.adapter.mkdir).not.toHaveBeenCalled();
    expect(world.adapter.trashSystem).not.toHaveBeenCalled();
    expect(world.adapter.trashLocal).not.toHaveBeenCalled();
    expect([...world.disk].sort()).toEqual([ARCHIVE, SKILLS]);
    // Tracking is kept (re-recorded from the walk, never dropped).
    expect(world.calls.deleteDir).toEqual([]);
    expect([...world.tracked.keys()].sort()).toEqual([ARCHIVE, SKILLS]);
    expect(world.calls.setDir.sort()).toEqual([ARCHIVE, SKILLS]);
    // The next complete sync sees both folders on both sides and tracked: nothing to delete on the server.
    expect(await world.nextSyncDeletions()).toEqual([]);
  });

  it('[SPEC:MIR-7] a dot folder that only the server has is created locally, tracked, and left alone by the next sync', async () => {
    const world = dotWorld({ disk: [], server: [SKILLS], tracked: [] });

    const plan = await world.mirror.planRemoteMirror();
    expect(plan.createDirs.sort()).toEqual([ARCHIVE, SKILLS]);
    expect(plan.deleteDirs).toEqual([]);

    const result = await world.mirror.applyRemoteMirror(world.client, plan);

    expect(result.errors).toEqual([]);
    expect(result.createdDirs).toBe(2);
    expect([...world.tracked.keys()].sort()).toEqual([ARCHIVE, SKILLS]);
    expect(await world.nextSyncDeletions()).toEqual([]);
  });

  it('[SPEC:MIR-8] a local-only dot folder is part of the plan\'s deletions and is removed per the Deleted files setting', async () => {
    const world = dotWorld({ disk: [SKILLS, LOCAL_ONLY], server: [SKILLS], tracked: [SKILLS] });

    const plan = await world.mirror.planRemoteMirror();

    expect(plan.ok).toBe(true);
    expect(plan.createDirs).toEqual([]);
    expect(plan.deleteDirs).toEqual([LOCAL_ONLY]);

    const result = await world.mirror.applyRemoteMirror(world.client, plan);

    expect(world.adapter.trashSystem).toHaveBeenCalledTimes(1);
    expect(world.adapter.trashSystem).toHaveBeenCalledWith(LOCAL_ONLY);
    expect(result.errors).toEqual([]);
    expect(result.deleted).toBe(1);
    expect([...world.disk].sort()).toEqual([ARCHIVE, SKILLS]);
    expect([...world.tracked.keys()].sort()).toEqual([ARCHIVE, SKILLS]);
    expect(await world.nextSyncDeletions()).toEqual([]);
  });

  describe.each<[string, Partial<World>]>([
    ['the removal throws', { trashThrows: [LOCAL_ONLY] }],
    ['the folder is still on the disk after the removal', { stillThereAfterTrash: [LOCAL_ONLY] }],
    ['the disk cannot be asked (stat throws), which counts as still there', { statThrows: [LOCAL_ONLY] }],
  ])('a local-only dot folder that could not be removed: %s', (_label, failure) => {
    it('[SPEC:MIR-8] is reported as an error and stays tracked, so no sync deletes it from the server or uploads it', async () => {
      const world = dotWorld({
        disk: [SKILLS, LOCAL_ONLY], server: [SKILLS], tracked: [SKILLS, LOCAL_ONLY], ...failure,
      });

      const plan = await world.mirror.planRemoteMirror();
      expect(plan.deleteDirs).toEqual([LOCAL_ONLY]);

      const result = await world.mirror.applyRemoteMirror(world.client, plan);

      expect(result.deleted).toBe(0);
      expect(result.errors.map((e) => e.path)).toEqual([LOCAL_ONLY]);
      // Tracked at the leftover's place: untracked, the next sync would create it on the server.
      expect(world.tracked.has(LOCAL_ONLY)).toBe(true);
      expect(world.tracked.has(SKILLS)).toBe(true);
    });
  });
});

describe('[SPEC:EXCL-ALIAS-5] MirrorService.applyRemoteMirror asks the guard before it creates a local folder', () => {
  it('refuses a folder the disk resolves into a protected entry, and creates the ordinary ones of the same plan', async () => {
    const disk = makeAliasingDisk();
    for (const folder of ['.git', '.git/hooks', 'Notes']) disk.addFolder(folder);
    const alias = `.git${SOFT_HYPHEN}/hooks/sub`;
    const { mirror, client } = build({
      app: {
        vault: { configDir: '.obsidian', getAllFolders: () => [], adapter: disk.adapter },
      } as unknown as MirrorDeps['app'],
    });

    const result = await mirror.applyRemoteMirror(client, plan({ createDirs: [alias, 'Fresh', 'notes/sub'] }));

    expect(result.errors.map((e) => e.path)).toEqual([alias]);
    expect(result.errors[0].message).toContain('Refusing to change');
    expect(result.createdDirs).toBe(2);
    expect(disk.mutations).toEqual(['mkdir:Fresh', 'mkdir:Notes/sub']);
    expect(disk.nodes.has('.git/hooks/sub')).toBe(false);
  });
});
