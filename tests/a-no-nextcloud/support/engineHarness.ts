// Shared engine test harness: an in-memory local vault, a StateDB over a fake adapter, and helpers that
// drive the real SyncEngine.processRemoteFile.
import { doubles } from '../../testkit';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { StateDB } from '../../../src/data/StateDB';
import type { CreationTimeSupport } from '../../../src/data/creationTimeProbe';
import { DEFAULT_SETTINGS, FileState, RemoteFileInfo, SyncSessionSummary } from '../../../src/types';
import { dec, enc, makeStateAdapter, toBuf } from './worldShared';

export { dec, enc, makeStateAdapter, toBuf };
export const PLUGIN_DIR = '.obsidian/plugins/nextcloud-sync';

export function makeSummary(): SyncSessionSummary {
  return {
    startedAt: 0, completedAt: null, uploadedCount: 0, downloadedCount: 0, deletedCount: 0,
    mergedCount: 0, conflictedCount: 0, errorCount: 0, retriedFiles: [], pluginsNeedingRestart: [], errors: [], oversizeSkippedPaths: new Set(), ceilingSkippedPaths: new Set(), quarantinedPaths: new Set(),
  };
}

// In-memory local vault. `files` maps path -> current content; a path that is absent means the file does
// not exist locally. mtimes are fixed per path so the deterministic strategies are predictable.
// `ctimes` holds creation times per path; `support` is the platform creation-time capability the fake reports.
export function makeLocalAdapter(
  files: Record<string, string>,
  mtimes: Record<string, number> = {},
  ctimes: Record<string, number> = {},
  support: CreationTimeSupport = 'untrusted',
) {
  const mtimeOf = (p: string): number => mtimes[p] ?? 1_000;
  const recordCtime = (p: string, ctime?: number): void => {
    if (support === 'settable' && ctime !== undefined) ctimes[p] = ctime;
  };
  return {
    files,
    ctimes,
    stat: doubles.fn(async (p: string) => {
      if (!(p in files)) return null;
      const base = { size: enc.encode(files[p]).length, mtime: mtimeOf(p) };
      return support !== 'untrusted' && p in ctimes ? { ...base, ctime: ctimes[p] } : base;
    }),
    creationTimeSupport: doubles.fn(async () => support),
    setCreationTime: doubles.fn(async (p: string, ms: number) => {
      if (!(p in files)) return 'absent' as const;
      if (support !== 'settable') return 'ineffective' as const;
      ctimes[p] = ms;
      return 'applied' as const;
    }),
    exists: doubles.fn(async (p: string) => p in files),
    read: doubles.fn(async (p: string) => files[p] ?? ''),
    readBinary: doubles.fn(async (p: string) => toBuf(files[p] ?? '')),
    atomicWrite: doubles.fn(async (p: string, d: string, _mtime?: number, ctime?: number) => {
      files[p] = d; recordCtime(p, ctime);
    }),
    atomicWriteBinary: doubles.fn(async (p: string, d: ArrayBuffer, _mtime?: number, ctime?: number) => {
      files[p] = dec.decode(d); recordCtime(p, ctime);
    }),
    writeBinary: doubles.fn(async (p: string, d: ArrayBuffer) => { files[p] = dec.decode(d); }),
    remove: doubles.fn(async (p: string) => { delete files[p]; }),
  };
}

export async function buildEngine(
  localAdapter: Record<string, unknown>,
  client: Record<string, unknown>,
  settings: Partial<typeof DEFAULT_SETTINGS> = {},
  uploadStrategy: Record<string, unknown> = { upload: doubles.fn(async () => 'uploaded' as const) },
) {
  const stateDB = new StateDB(makeStateAdapter(), PLUGIN_DIR, 'dev1');
  await stateDB.load();
  const baseStore = {
    get: doubles.fn(() => undefined), set: doubles.fn(), delete: doubles.fn(),
    requestSave: doubles.fn(), flush: doubles.fn(async () => undefined),
  };
  const engine = new SyncEngine({
    app: {}, settings: { ...DEFAULT_SETTINGS, ...settings },
    localAdapter, stateDB, baseStore, statusBar: {}, webdavFactory: {},
    pluginDir: PLUGIN_DIR, configDir: '.obsidian',
  } as never);
  (engine as unknown as { client: unknown }).client = client;
  (engine as unknown as { uploadStrategy: unknown }).uploadStrategy = uploadStrategy;
  return { engine, stateDB, baseStore };
}

export const callProcessRemote = (e: SyncEngine, r: RemoteFileInfo, s: SyncSessionSummary) =>
  (e as unknown as {
    processRemoteFile: (r: RemoteFileInfo, s: SyncSessionSummary) => Promise<void>;
  }).processRemoteFile(r, s);

export const remoteOf = (path: string, body: string, over: Partial<RemoteFileInfo> = {}): RemoteFileInfo =>
  ({
    path, fileId: 'f1', checksum: null, etag: 'remote-etag',
    size: enc.encode(body).length, lastModified: 9_000, ...over,
  });

// Seed an unrelated tracked file so the StateDB is non-empty (the engine is past its first sync).
export function seedUnrelated(stateDB: StateDB): void {
  const other: FileState = {
    path: 'unrelated.md', localHash: 'h', remoteId: 'h', idType: 'sha256',
    size: 1, mtime: 1, remoteFileId: null, isConflicted: false,
  };
  stateDB.setFile(other);
}
