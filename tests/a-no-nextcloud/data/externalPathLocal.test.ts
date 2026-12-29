// [SPEC:EXT-6] The local side of the gates for paths outside the vault (docs/spec.md §9.3b): no local operation may
// reach the disk with such a path, and none may answer as if the file were simply absent.
import { App, DataAdapter, TFile } from 'obsidian';
import { describe, it, expect, doubles } from '../../testkit';
import { LocalAdapter } from '../../../src/data/LocalAdapter';
import { ProtectedPathError, ProtectedPathGuard } from '../../../src/data/ProtectedPathGuard';
import { fromRemotePath, hrefToRelative, isSafeVaultRelativePath } from '../../../src/network/remotePath';
import { LocalRemovalDeps, LocalRemovalTarget, removeLocalPath } from '../../../src/sync/deletion/localRemoval';
import { probeLocalPresence, probeLocalPresenceAll } from '../../../src/sync/scan/localPresence';
import { ExternalPathError } from '../../../src/util/externalPath';

const CONFIG_DIR = '.obsidian';
const BASE = 'Vault';
const BASE_URL = 'https://cloud.example.com/remote.php/dav/files/user';
const EXTERNAL = [
  'file:/tmp/a.md',
  'file:C:/a.md',
  'file:///a',
  '/file:/a',
  'file:',
  '\\file:/a',
  'file:/tmp/my note \u65e5\u672c.md',
];
const INSIDE = 'Notes/a.md';

interface Stat { type: 'file' | 'folder'; size: number; mtime: number; ctime: number }
const FILE_STAT: Stat = { type: 'file', size: 0, mtime: 1, ctime: 1 };
// The test double takes a path; the published typings declare no constructor argument.
const TestFile = TFile as unknown as new (path: string) => TFile;

// Records the name of every DataAdapter method that is called, whichever it is, so "no disk call" covers all of them.
function recordingAdapter(overrides: Record<string, () => unknown> = {}) {
  const calls: string[] = [];
  const answers: Record<string, () => unknown> = {
    exists: () => false,
    stat: () => FILE_STAT,
    list: () => ({ files: [], folders: [] }),
    read: () => '',
    readBinary: () => new ArrayBuffer(0),
    trashSystem: () => true,
    ...overrides,
  };
  const adapter = new Proxy({} as Record<string, unknown>, {
    get: (_target, name) => {
      if (typeof name !== 'string') return undefined;
      return async () => {
        calls.push(name);
        return answers[name]?.();
      };
    },
  }) as unknown as DataAdapter;
  return { adapter, calls };
}

type Invoke = (local: LocalAdapter, path: string) => Promise<unknown>;

// Every public LocalAdapter method that takes a path and touches the disk. removeTmp only acts on a temp-file name, so
// its row appends the temp suffix: without it the zero-call assertion would pass for the wrong reason.
const PATH_METHODS: Array<[string, Invoke]> = [
  ['setCreationTime', (local, path) => local.setCreationTime(path, 1_700_000_000_000)],
  ['atomicWrite', (local, path) => local.atomicWrite(path, 'x')],
  ['atomicWriteBinary', (local, path) => local.atomicWriteBinary(path, new ArrayBuffer(0))],
  ['beginStaging', (local, path) => local.beginStaging(path)],
  ['read', (local, path) => local.read(path)],
  ['readBinary', (local, path) => local.readBinary(path)],
  ['exists', (local, path) => local.exists(path)],
  ['stat', (local, path) => local.stat(path)],
  ['list', (local, path) => local.list(path)],
  ['removeTmp', (local, path) => local.removeTmp(`${path}.ncs.tmp`)],
];
// Public methods that take no path.
const NO_PATH_METHODS = ['creationTimeSupport', 'dispose', 'listVaultFiles'];
// Public methods that take a path but only touch in-memory state.
const NO_DISK_METHODS = ['ignore', 'shouldIgnore'];
// Private helpers: reachable only through the methods above.
const PRIVATE_METHODS = [
  'effectiveCtime', 'correctTunneling', 'findOpenTFile', 'ensureParentDir', 'vaultPath', 'modifyIfOpen', 'replaceViaTmp',
];

describe('[SPEC:EXT-6] LocalAdapter refuses a path outside the vault', () => {
  it('the table covers every method of LocalAdapter', () => {
    const own = Object.getOwnPropertyNames(LocalAdapter.prototype).filter((name) => name !== 'constructor');
    const tabled = PATH_METHODS.map(([name]) => name);
    const known = new Set([...tabled, ...NO_PATH_METHODS, ...NO_DISK_METHODS, ...PRIVATE_METHODS]);
    expect(own.filter((name) => !known.has(name))).toEqual([]);
    expect(tabled.filter((name) => !own.includes(name))).toEqual([]);
  });

  describe.each(PATH_METHODS)('%s', (_name, invoke) => {
    it.each(EXTERNAL)('throws ExternalPathError without any disk call: %s', async (path) => {
      const { adapter, calls } = recordingAdapter();
      const local = new LocalAdapter(adapter);
      await expect(invoke(local, path)).rejects.toBeInstanceOf(ExternalPathError);
      expect(calls).toEqual([]);
      local.dispose();
    });

    it('reaches the disk for a path inside the vault', async () => {
      const { adapter, calls } = recordingAdapter();
      const local = new LocalAdapter(adapter);
      await invoke(local, INSIDE);
      expect(calls.length).toBeGreaterThan(0);
      local.dispose();
    });
  });
});

describe('[SPEC:EXT-6] ProtectedPathGuard refuses a path outside the vault', () => {
  it.each(EXTERNAL)('rejects without touching the disk: %s', async (path) => {
    const { adapter, calls } = recordingAdapter();
    const error: unknown = await new ProtectedPathGuard(adapter, CONFIG_DIR).assertAllowed(path).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ProtectedPathError);
    expect((error as Error).message).toBe(`Refusing to change "${path}": it is outside the vault`);
    expect(calls).toEqual([]);
  });

  it('asks the disk about a path inside the vault', async () => {
    const { adapter, calls } = recordingAdapter();
    await new ProtectedPathGuard(adapter, CONFIG_DIR).assertAllowed(INSIDE);
    expect(calls).toEqual(['exists']);
  });
});

function removalWorld(indexed: TFile | null) {
  let onDisk = true;
  const disk = recordingAdapter({
    stat: () => (onDisk ? FILE_STAT : null),
    trashSystem: () => {
      onDisk = false;
      return true;
    },
  });
  const getAbstractFileByPath = doubles.fn(() => indexed);
  const trashFile = doubles.fn(async () => undefined);
  const markOwnEvent = doubles.fn();
  const deps: LocalRemovalDeps = {
    app: {
      vault: { adapter: disk.adapter, configDir: CONFIG_DIR, getAbstractFileByPath },
      fileManager: { trashFile },
    } as unknown as App,
    stateDB: { getAllFiles: () => [], getAllDirs: () => [] },
    markOwnEvent,
  };
  return { deps, calls: disk.calls, getAbstractFileByPath, trashFile, markOwnEvent };
}

describe('[SPEC:EXT-6] removeLocalPath leaves a path outside the vault alone', () => {
  const cases: Array<[string, LocalRemovalTarget]> = EXTERNAL.flatMap(
    (path): Array<[string, LocalRemovalTarget]> => [[path, 'any'], [path, 'folder']],
  );

  it.each(cases)('answers absent without any removal: %s (%s)', async (path, target) => {
    const world = removalWorld(null);
    await expect(removeLocalPath(world.deps, path, target)).resolves.toBe('absent');
    expect(world.calls).toEqual([]);
    expect(world.getAbstractFileByPath).not.toHaveBeenCalled();
    expect(world.trashFile).not.toHaveBeenCalled();
    expect(world.markOwnEvent).not.toHaveBeenCalled();
  });

  it('removes an indexed file inside the vault through trashFile', async () => {
    const world = removalWorld(new TestFile(INSIDE));
    await expect(removeLocalPath(world.deps, INSIDE, 'any')).resolves.toBe('removed');
    expect(world.trashFile).toHaveBeenCalledTimes(1);
  });

  it('removes an unindexed file inside the vault through the adapter', async () => {
    const world = removalWorld(null);
    await expect(removeLocalPath(world.deps, INSIDE, 'any')).resolves.toBe('removed');
    expect(world.calls).toContain('trashSystem');
  });
});

describe('[SPEC:EXT-6] probeLocalPresence keeps a path outside the vault as present', () => {
  // The disk answers "absent", which callers may read as a deletion.
  const absentDisk = () => recordingAdapter({ stat: () => null });

  it.each(EXTERNAL)('answers present without stat or log: %s', async (path) => {
    const { adapter, calls } = absentDisk();
    const logger = { log: doubles.fn(async () => undefined) };
    await expect(probeLocalPresence(adapter, path, logger)).resolves.toBe('present');
    expect(calls).toEqual([]);
    expect(logger.log).not.toHaveBeenCalled();
  });

  it('probeLocalPresenceAll keeps every outside path and asks the disk only about the others', async () => {
    const { adapter, calls } = absentDisk();
    const logger = { log: doubles.fn(async () => undefined) };
    await expect(probeLocalPresenceAll(adapter, [...EXTERNAL, INSIDE], logger)).resolves.toEqual(new Set(EXTERNAL));
    expect(calls).toEqual(['stat']);
    expect(logger.log).not.toHaveBeenCalled();
  });
});

describe('[SPEC:EXT-6] a remote entry never maps to a path outside the vault', () => {
  it.each(EXTERNAL)('isSafeVaultRelativePath is false: %s', (path) => {
    expect(isSafeVaultRelativePath(path)).toBe(false);
  });

  it.each(EXTERNAL)('fromRemotePath is null with and without a base folder: %s', (path) => {
    expect(fromRemotePath('', path)).toBeNull();
    expect(fromRemotePath(BASE, `${BASE}/${path}`)).toBeNull();
  });

  it.each(EXTERNAL)('hrefToRelative is null: %s', (path) => {
    const href = `${new URL(BASE_URL).pathname}/${BASE}/${path.split('/').map(encodeURIComponent).join('/')}`;
    expect(hrefToRelative(BASE_URL, BASE, href)).toBeNull();
  });

  it.each(['file.md', 'file-notes/a.md', 'sub/file:x.md', 'File:/a'])('still maps a path inside the vault: %s', (path) => {
    expect(isSafeVaultRelativePath(path)).toBe(true);
    expect(fromRemotePath(BASE, `${BASE}/${path}`)).toBe(path);
  });
});
