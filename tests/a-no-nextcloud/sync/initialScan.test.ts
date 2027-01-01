import { describe, it, expect, doubles, type Mock } from '../../testkit';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { LocalAdapter } from '../../../src/data/LocalAdapter';
import { RemoteFileInfo } from '../../../src/types';
import { MAX_HASH_SIZE } from '../../../src/util/limits';
import { TFile, Vault, DataAdapter } from 'obsidian';
import { spec } from '../support/specRef';

// Cast TFile to allow construction in tests (same pattern as LocalAdapter.test.ts).
type MockTFileCtor = new (path: string, stat?: { ctime?: number; mtime?: number; size?: number }) => TFile;
const MockTFile = TFile as unknown as MockTFileCtor;

function makeDataAdapter(): DataAdapter {
  return {
    read: doubles.fn(),
    write: doubles.fn(),
    readBinary: doubles.fn(async () => new ArrayBuffer(0)),
    writeBinary: doubles.fn(),
    exists: doubles.fn(async () => false),
    remove: doubles.fn(),
    rename: doubles.fn(),
    mkdir: doubles.fn(),
    stat: doubles.fn(async () => null),
    list: doubles.fn(async () => ({ files: [], folders: [] })),
  } as unknown as DataAdapter;
}

function makeVault(files: TFile[], adapter: DataAdapter): Vault {
  return {
    adapter,
    getAbstractFileByPath: doubles.fn(() => null),
    getFiles: doubles.fn(() => files),
    trash: doubles.fn(),
  } as unknown as Vault;
}

// First-sync optimizations: no double whole-vault hash (executePlan reuses the scan), size-first
// plan classification, and a size-gate that defers hashing of large files during the scan.

const SETTINGS = {
  // Config-folder sync OFF so enumerateIncludedPaths() returns [] (keeps the scan to the vault tree).
  syncConfigFolder: false,
  configSync: { appearance: false, themesSnippets: false, hotkeys: false, corePlugins: false, bookmarks: false },
  networkConcurrency: 8,
};

function makeEngine(localAdapter: unknown) {
  const opts = {
    app: {}, settings: SETTINGS, localAdapter,
    stateDB: {}, statusBar: {}, webdavFactory: {},
    pluginDir: '.obsidian/plugins/x', configDir: '.obsidian',
  };
  return new SyncEngine(opts as never);
}

// LocalFiles has no hash field.
type LocalFiles = Map<string, { size: number; mtime: number }>;

// --- size-first hashing: buildInitialPlan is async and hashes lazily ---

describe('SyncEngine.buildInitialPlan — size-first lazy hash (Task 3)', () => {
  const remote = (path: string, over: Partial<RemoteFileInfo> = {}): RemoteFileInfo => ({
    path, fileId: 'f', checksum: null, etag: 'e', size: 100, lastModified: 1, ...over,
  });

  it('size-first: local-only file → uploads, readBinary NOT called', async () => {
    const readBinary = doubles.fn(async () => new ArrayBuffer(0));
    const localAdapter = { readBinary };
    const engine = makeEngine(localAdapter);
    const localFiles: LocalFiles = new Map([['local.md', { size: 10, mtime: 1 }]]);
    const plan = await (engine as unknown as {
      buildInitialPlan(l: LocalFiles, r: RemoteFileInfo[]): Promise<{ uploads: string[]; downloads: string[]; conflicts: string[]; unchanged: string[] }>;
    }).buildInitialPlan(localFiles, []);
    expect(plan.uploads).toContain('local.md');
    expect(readBinary).not.toHaveBeenCalled();
  });

  it('size-first: size mismatch → conflicts, readBinary NOT called', async () => {
    const readBinary = doubles.fn(async () => new ArrayBuffer(0));
    const localAdapter = { readBinary };
    const engine = makeEngine(localAdapter);
    const localFiles: LocalFiles = new Map([['a.md', { size: 50, mtime: 1 }]]);
    const plan = await (engine as unknown as {
      buildInitialPlan(l: LocalFiles, r: RemoteFileInfo[]): Promise<{ uploads: string[]; downloads: string[]; conflicts: string[]; unchanged: string[] }>;
    }).buildInitialPlan(localFiles, [remote('a.md', { size: 100, checksum: 'SOMESUM' })]);
    expect(plan.conflicts).toContain('a.md');
    expect(readBinary).not.toHaveBeenCalled();
  });

  it('size-first: size match + matching server checksum → unchanged, readBinary called for ONLY this file', async () => {
    // readBinary returns an empty ArrayBuffer; emptyHash is its known SHA-256.
    const emptyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const readBinary = doubles.fn(async () => new ArrayBuffer(0));
    // The signature stat is taken right before the hash read (docs/spec.md §5.3b); the local files here are the plan input.
    const localFiles: LocalFiles = new Map([
      ['upload.md', { size: 10, mtime: 1 }],
      ['conflict.md', { size: 50, mtime: 1 }],
      ['match.md', { size: 0, mtime: 1 }],
    ]);
    const stat = doubles.fn(async (p: string) => {
      const f = localFiles.get(p);
      return f ? { size: f.size, mtime: f.mtime, ctime: 0 } : null;
    });
    const localAdapter = { readBinary, stat };
    const engine = makeEngine(localAdapter);
    // Three files: one upload (no remote), one size-mismatch (conflict), one match (unchanged).
    const plan = await (engine as unknown as {
      buildInitialPlan(l: LocalFiles, r: RemoteFileInfo[]): Promise<{ uploads: string[]; downloads: string[]; conflicts: string[]; unchanged: string[] }>;
    }).buildInitialPlan(localFiles, [
      remote('conflict.md', { size: 100, checksum: emptyHash }),
      remote('match.md', { size: 0, checksum: emptyHash }),
    ]);
    expect(plan.uploads).toContain('upload.md');
    expect(plan.conflicts).toContain('conflict.md');
    expect(plan.unchanged).toContain('match.md');
    // readBinary should be called ONLY for match.md (the only file needing a hash proof).
    expect(readBinary).toHaveBeenCalledTimes(1);
    expect(readBinary).toHaveBeenCalledWith('match.md');
  });

  it('size-first: size match but no server checksum → conflict, readBinary NOT called', async () => {
    const readBinary = doubles.fn(async () => new ArrayBuffer(0));
    const localAdapter = { readBinary };
    const engine = makeEngine(localAdapter);
    const localFiles: LocalFiles = new Map([['a.md', { size: 100, mtime: 1 }]]);
    const plan = await (engine as unknown as {
      buildInitialPlan(l: LocalFiles, r: RemoteFileInfo[]): Promise<{ uploads: string[]; downloads: string[]; conflicts: string[]; unchanged: string[] }>;
    }).buildInitialPlan(localFiles, [remote('a.md', { size: 100, checksum: null })]);
    expect(plan.conflicts).toContain('a.md');
    expect(readBinary).not.toHaveBeenCalled();
  });

  it('size-first: size match but file exceeds MAX_HASH_SIZE → conflict, readBinary NOT called', async () => {
    const readBinary = doubles.fn(async () => new ArrayBuffer(0));
    const localAdapter = { readBinary };
    const engine = makeEngine(localAdapter);
    const bigSize = MAX_HASH_SIZE + 1;
    const localFiles: LocalFiles = new Map([['big.bin', { size: bigSize, mtime: 1 }]]);
    const plan = await (engine as unknown as {
      buildInitialPlan(l: LocalFiles, r: RemoteFileInfo[]): Promise<{ uploads: string[]; downloads: string[]; conflicts: string[]; unchanged: string[] }>;
    }).buildInitialPlan(localFiles, [remote('big.bin', { size: bigSize, checksum: 'SOMESUM' })]);
    expect(plan.conflicts).toContain('big.bin');
    expect(readBinary).not.toHaveBeenCalled();
  });
});


describe('SyncEngine.buildInitialPlan — signature of an unchanged path (docs/spec.md §5.3b)', () => {
  const emptyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  type Plan = {
    uploads: string[]; downloads: string[]; conflicts: string[]; unchanged: string[];
    unchangedSignatures: Map<string, { mtime: number; size: number }>;
  };
  const remote = (path: string, over: Partial<RemoteFileInfo> = {}): RemoteFileInfo => ({
    path, fileId: 'f', checksum: emptyHash, etag: 'e', size: 0, lastModified: 1, ...over,
  });
  const plan = (localAdapter: unknown, local: LocalFiles, remotes: RemoteFileInfo[]) =>
    (makeEngine(localAdapter) as unknown as { buildInitialPlan(l: LocalFiles, r: RemoteFileInfo[]): Promise<Plan> })
      .buildInitialPlan(local, remotes);

  it(`${spec('ETG-3')} stats BEFORE the hash read and keeps that stat as the signature of an unchanged path`, async () => {
    const readBinary = doubles.fn(async () => new ArrayBuffer(0));
    const stat = doubles.fn(async () => ({ size: 0, mtime: 777 }));
    const result = await plan({ readBinary, stat }, new Map([['m.md', { size: 0, mtime: 1 }]]), [remote('m.md')]);
    expect(result.unchanged).toEqual(['m.md']);
    // The scan's mtime (1) is not the signature: the fresh pre-read stat (777) is.
    expect(result.unchangedSignatures).toEqual(new Map([['m.md', { mtime: 777, size: 0 }]]));
    expect(stat.mock.invocationCallOrder[0]).toBeLessThan(readBinary.mock.invocationCallOrder[0]);
  });

  it(`${spec('ETG-3')} gives a conflict (hash differs) and a path that needs no hash no signature`, async () => {
    const readBinary = doubles.fn(async () => new ArrayBuffer(0));
    const stat = doubles.fn(async () => ({ size: 0, mtime: 5 }));
    const result = await plan({ readBinary, stat }, new Map([
      ['diff.md', { size: 0, mtime: 1 }], ['up.md', { size: 3, mtime: 1 }], ['size.md', { size: 4, mtime: 1 }],
    ]), [remote('diff.md', { checksum: 'OTHER' }), remote('size.md', { size: 9 })]);
    expect(result.conflicts).toEqual(expect.arrayContaining(['diff.md', 'size.md']));
    expect(result.uploads).toEqual(['up.md']);
    expect(result.unchanged).toEqual([]);
    expect(result.unchangedSignatures.size).toBe(0);
  });

  it(`${spec('ETG-3')} drops a file that vanished between the scan and the stat from every bucket without reading it`, async () => {
    const readBinary = doubles.fn(async () => new ArrayBuffer(0));
    const stat = doubles.fn(async () => null);
    const result = await plan({ readBinary, stat }, new Map([['gone.md', { size: 0, mtime: 1 }]]), [remote('gone.md')]);
    expect([...result.uploads, ...result.downloads, ...result.conflicts, ...result.unchanged]).toEqual([]);
    expect(result.unchangedSignatures.size).toBe(0);
    expect(readBinary).not.toHaveBeenCalled();
  });
});


describe('SyncEngine.buildInitialPlan — size-first (P0-C / FR-011)', () => {
  const engine = makeEngine({
    readBinary: doubles.fn(async () => new ArrayBuffer(0)),
  });
  const buildPlan = (local: LocalFiles, remote: RemoteFileInfo[]) =>
    (engine as unknown as { buildInitialPlan(l: LocalFiles, r: RemoteFileInfo[]): Promise<{ uploads: string[]; downloads: string[]; conflicts: string[]; unchanged: string[] }> })
      .buildInitialPlan(local, remote);

  const remote = (path: string, over: Partial<RemoteFileInfo> = {}): RemoteFileInfo => ({
    path, fileId: 'f', checksum: null, etag: 'e', size: 100, lastModified: 1, ...over,
  });

  it('classifies a both-sides file with differing size as a conflict (no hash needed)', async () => {
    const local: LocalFiles = new Map([['a.md', { size: 50, mtime: 1 }]]);
    const plan = await buildPlan(local, [remote('a.md', { size: 100, checksum: 'AAA' })]);
    // Sizes differ → conflict.
    expect(plan.conflicts).toContain('a.md');
    expect(plan.unchanged).not.toContain('a.md');
  });

  it('classifies same-size with no server checksum as a conflict (cannot prove unchanged)', async () => {
    const local: LocalFiles = new Map([['a.md', { size: 100, mtime: 1 }]]);
    const plan = await buildPlan(local, [remote('a.md', { size: 100, checksum: null })]);
    expect(plan.conflicts).toContain('a.md');
  });

  it('uploads a local-only file and downloads a remote-only file', async () => {
    const local: LocalFiles = new Map([['localonly.md', { size: 10, mtime: 1 }]]);
    const plan = await buildPlan(local, [remote('remoteonly.md')]);
    expect(plan.uploads).toContain('localonly.md');
    expect(plan.downloads).toContain('remoteonly.md');
  });
});

describe('SyncEngine.scanLocalFiles — no pre-hashing (Task 3 / FR-012)', () => {
  it('returns only size+mtime; readBinary is never called during the scan', async () => {
    // scanLocalFiles does not hash files at all.
    const readBinary = doubles.fn(async () => new ArrayBuffer(1));
    const rawAdapter = makeDataAdapter();
    (rawAdapter.readBinary as Mock).mockImplementation(readBinary);
    const vault = makeVault(
      [
        new MockTFile('small.md', { size: 4, mtime: 1 }),
        new MockTFile('big.bin', { size: MAX_HASH_SIZE + 1, mtime: 1 }),
      ],
      rawAdapter,
    );
    const localAdapter = new LocalAdapter(rawAdapter, vault);
    const engine = makeEngine(localAdapter);
    const scan = await (engine as unknown as { scanLocalFiles(): Promise<Map<string, { size: number; mtime: number }>> }).scanLocalFiles();
    // Both files must be present with correct stats.
    expect(scan.get('small.md')).toEqual({ size: 4, mtime: 1 });
    expect(scan.get('big.bin')).toEqual({ size: MAX_HASH_SIZE + 1, mtime: 1 });
    // readBinary must NOT be called at all during the scan.
    expect(readBinary).not.toHaveBeenCalled();
  });
});

describe('SyncEngine.executePlan — reuses the scan (P0-C / FR-010, no double hash)', () => {
  it('does not call scanLocalFiles again when given the localFiles map', async () => {
    const localAdapter = {
      readBinary: doubles.fn(async () => new ArrayBuffer(0)),
      stat: doubles.fn(async () => ({ size: 0, mtime: 1 })),
    };
    const engine = makeEngine(localAdapter);
    const scanSpy = doubles.spyOn(engine as unknown as { scanLocalFiles: () => Promise<unknown> }, 'scanLocalFiles');
    (engine as unknown as { client: unknown }).client = {};
    (engine as unknown as { uploadStrategy: unknown }).uploadStrategy = { upload: doubles.fn(async () => 'skipped') };
    (engine as unknown as { opts: { stateDB: unknown } }).opts.stateDB = { setFile: doubles.fn() };
    (engine as unknown as { opts: { statusBar: unknown } }).opts.statusBar = { setProgress: doubles.fn() };

    const localFiles: LocalFiles = new Map([['a.md', { size: 0, mtime: 1 }]]);
    const summary = { uploadedCount: 0, oversizeSkippedPaths: new Set<string>(), ceilingSkippedPaths: new Set(), quarantinedPaths: new Set() };
    await (engine as unknown as {
      executePlan(p: unknown, r: unknown[], s: unknown, l: unknown): Promise<void>;
    }).executePlan(
      { uploads: ['a.md'], downloads: [], conflicts: [], unchanged: [], deletes: [], unchangedSignatures: new Map() },
      [], summary, localFiles,
    );
    expect(scanSpy).not.toHaveBeenCalled();
    // The stubbed strategy reports 'skipped' (over the size limit), which the first-sync upload site records.
    expect([...summary.oversizeSkippedPaths]).toEqual(['a.md']);
  });
});
