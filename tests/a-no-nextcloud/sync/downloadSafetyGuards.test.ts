// [SPEC:SG-1..SG-4][SPEC:WB-1..WB-2] Download safety guards (docs/spec.md §9.2).
// (1) Server-anomaly guard: never overwrite local with a body whose length disagrees with the size
//     the server advertised (0-byte / truncated). (2) Write-back verification: atomicWriteBinary
//     confirms the file landed at the intended byte length (fsync is unavailable).
import { DataAdapter } from 'obsidian';
import { describe, it, expect, doubles } from '../../testkit';
import { isAnomalousRemoteContent } from '../../../src/util/limits';
import { LocalAdapter } from '../../../src/data/LocalAdapter';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { StateDB } from '../../../src/data/StateDB';
import { DEFAULT_SETTINGS, FileState, RemoteFileInfo, SyncSessionSummary } from '../../../src/types';

const buf = (n: number): ArrayBuffer => new Uint8Array(n).buffer;

describe('[SPEC:[SPEC:SG-1]..SG-4] isAnomalousRemoteContent (empty-body server-anomaly guard)', () => {
  it('[SPEC:SG-1] advertised >0 but received 0 (server returned empty body) → anomalous', () => {
    expect(isAnomalousRemoteContent(10, 0)).toBe(true);
  });
  it('[SPEC:SG-3] legitimately empty (advertised 0, received 0) → NOT anomalous', () => {
    expect(isAnomalousRemoteContent(0, 0)).toBe(false);
  });
  it('[SPEC:SG-3] advertised == received → NOT anomalous', () => {
    expect(isAnomalousRemoteContent(123, 123)).toBe(false);
  });
  it('[SPEC:SG-3] NON-ZERO size mismatch is NOT anomalous (client byteLength ≠ server content-length on iOS; spec 025 fix)', () => {
    // Real-world: Obsidian requestUrl on iOS reports e.g. 1949 bytes for a 1948-byte file. Flagging this
    // refused legitimate downloads; only a truly empty (0-byte) body is an anomaly.
    expect(isAnomalousRemoteContent(1948, 1949)).toBe(false);
    expect(isAnomalousRemoteContent(10766, 10994)).toBe(false);
    expect(isAnomalousRemoteContent(100, 40)).toBe(false);
  });
});

function makeStateAdapter(files: Record<string, string> = {}): DataAdapter {
  const store = { ...files };
  return {
    read: doubles.fn(async (p: string) => store[p] ?? ''),
    write: doubles.fn(async (p: string, d: string) => { store[p] = d; }),
    readBinary: doubles.fn(), writeBinary: doubles.fn(),
    exists: doubles.fn(async (p: string) => p in store),
    remove: doubles.fn(async (p: string) => { delete store[p]; }),
    rename: doubles.fn(async (f: string, t: string) => { store[t] = store[f]; delete store[f]; }),
    stat: doubles.fn(), list: doubles.fn(),
  } as unknown as DataAdapter;
}
const PLUGIN_DIR = '.obsidian/plugins/obsidian-nextcloudsync';

function makeSummary(): SyncSessionSummary {
  return { startedAt: 0, completedAt: null, uploadedCount: 0, downloadedCount: 0, deletedCount: 0,
    mergedCount: 0, conflictedCount: 0, errorCount: 0, retriedFiles: [], pluginsNeedingRestart: [], errors: [], oversizeSkippedPaths: new Set(), ceilingSkippedPaths: new Set(), quarantinedPaths: new Set() };
}

describe('[SPEC:SG-2][SPEC:SG-4] SyncEngine.downloadFile refuses an anomalous remote body', () => {
  it('keeps local, does not write, does not advance Base, flags conflicted, queues retry', async () => {
    const stateDB = new StateDB(makeStateAdapter(), PLUGIN_DIR, 'dev-1');
    await stateDB.load();
    const base: FileState = { path: 'x.md', localHash: 'h', remoteId: 'e-old', idType: 'etag', size: 10, mtime: 1, remoteFileId: 'f', isConflicted: false };
    stateDB.setFile(base);

    const atomicWriteBinary = doubles.fn();
    const engine = new SyncEngine({
      app: {}, settings: { ...DEFAULT_SETTINGS }, localAdapter: { atomicWriteBinary },
      stateDB, statusBar: {}, webdavFactory: {}, pluginDir: PLUGIN_DIR, configDir: '.obsidian',
    } as never);
    const client = { downloadFile: doubles.fn(async () => buf(0)) }; // server returns 0 bytes…
    (engine as unknown as { client: unknown }).client = client;

    const remote: RemoteFileInfo = { path: 'x.md', fileId: 'f', checksum: null, etag: 'e-new', size: 10, lastModified: 0 }; // …but advertises 10
    const summary = makeSummary();
    await (engine as unknown as { downloadFile: (r: RemoteFileInfo, id: string, t: string, s: SyncSessionSummary) => Promise<void> })
      .downloadFile(remote, 'e-new', 'etag', summary);

    expect(client.downloadFile).toHaveBeenCalledTimes(1);
    expect(atomicWriteBinary).not.toHaveBeenCalled();          // local NOT overwritten
    expect(summary.downloadedCount).toBe(0);
    expect(summary.errorCount).toBe(1);
    expect((engine as unknown as { retryQueue: string[] }).retryQueue).toContain('x.md');
    expect(stateDB.getFile('x.md')?.remoteId).toBe('e-old');   // Base NOT advanced
    expect(stateDB.getFile('x.md')?.isConflicted).toBe(true);  // surfaced as conflicted
  });
});

function fakeFsAdapter(statOverride?: () => Promise<{ size: number; mtime: number } | null>): DataAdapter {
  const sizes = new Map<string, number>();
  return {
    writeBinary: doubles.fn(async (p: string, d: ArrayBuffer) => { sizes.set(p, d.byteLength); }),
    exists: doubles.fn(async (p: string) => sizes.has(p)),
    remove: doubles.fn(async (p: string) => { sizes.delete(p); }),
    rename: doubles.fn(async (f: string, t: string) => { sizes.set(t, sizes.get(f)!); sizes.delete(f); }),
    stat: doubles.fn(statOverride ?? (async (p: string) => (sizes.has(p) ? { size: sizes.get(p)!, mtime: 0 } : null))),
    mkdir: doubles.fn(), read: doubles.fn(), write: doubles.fn(), readBinary: doubles.fn(), list: doubles.fn(),
  } as unknown as DataAdapter;
}

describe('[SPEC:WB-1][SPEC:WB-2] LocalAdapter.atomicWriteBinary read-back verification', () => {
  it('WB-1 succeeds when the written size matches the intended byte length', async () => {
    const la = new LocalAdapter(fakeFsAdapter());
    await expect(la.atomicWriteBinary('note.md', buf(5))).resolves.toBeUndefined();
  });
  it('WB-2 throws when the read-back size mismatches (truncated/corrupt write)', async () => {
    const la = new LocalAdapter(fakeFsAdapter(async () => ({ size: 3, mtime: 0 }))); // server/FS lied: 3 ≠ 5
    await expect(la.atomicWriteBinary('note.md', buf(5))).rejects.toThrow(/write-back verification failed/);
  });
  it('WB-2 throws when the file is missing after write', async () => {
    const la = new LocalAdapter(fakeFsAdapter(async () => null));
    await expect(la.atomicWriteBinary('note.md', buf(5))).rejects.toThrow(/write-back verification failed/);
  });
});
