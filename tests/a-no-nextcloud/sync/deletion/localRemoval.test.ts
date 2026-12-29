// Direct tests for localRemoval: removing a local path the way the user's "Deleted files" setting says,
// including paths that are not in the vault index (dot folders such as `.archive`). (docs/spec.md §8)
//
// The adapter is a stateful model of the disk, not a set of canned answers: `trashSystem` really removes the
// path and its subtree only when it reports success, and `stat` reads the same map. That is what lets the
// post-removal `stat` check, the `trashSystem` -> `trashLocal` fallback and the "still on disk" failure be
// exercised for real instead of being asserted against hard-wired return values.
//
// Two properties matter most. (a) A path that is not removed must never be reported as removed: a throw or a
// leftover on disk reaches the caller, which keeps its tracking so the next sync retries. (b) The vault events
// this plugin causes are marked as its own BEFORE the removal starts, so the watcher cannot feed them back.
import { describe, it, expect, doubles, type Mock } from '../../../testkit';
import {
  LocalRemovalDeps,
  TrashOption,
  readTrashOption,
  removeLocalPath,
} from '../../../../src/sync/deletion/localRemoval';
import { TFile, TFolder } from '../../support/obsidian';
import { rootListing } from '../../support/rootListing';

type Kind = 'folder' | 'file';
type VaultArg = Parameters<typeof readTrashOption>[0];

interface Options {
  disk: Record<string, Kind>;
  /** Value `vault.getConfig('trashOption')` returns. */
  trashOption?: unknown;
  /** false = the vault has no `getConfig` at all. */
  hasGetConfig?: boolean;
  /** What `adapter.trashSystem` returns. Default true. */
  trashSystemResult?: boolean;
  trashSystemThrows?: Error;
  statThrows?: Error;
  /** Every removal API reports success but nothing leaves the disk. */
  leavesOnDisk?: boolean;
  /** Entries the vault index knows about, keyed by path. */
  index?: Record<string, TFile | TFolder>;
  trackedFiles?: string[];
  trackedDirs?: string[];
}

function build(opts: Options) {
  const disk = new Map<string, Kind>(Object.entries(opts.disk));
  const calls: string[] = [];
  const removeSubtree = (p: string): void => {
    for (const key of [...disk.keys()]) {
      if (key === p || key.startsWith(`${p}/`)) disk.delete(key);
    }
  };
  const removeUnlessStuck = (p: string): void => {
    if (!opts.leavesOnDisk) removeSubtree(p);
  };

  const adapter = {
    // `exists` and `list` answer from the same disk: the guard of docs/spec.md §9.3a compares them.
    exists: doubles.fn(async (p: string) => disk.has(p)),
    list: doubles.fn(async () => rootListing(
      [...disk].filter(([, kind]) => kind === 'file').map(([p]) => p),
      [...disk].filter(([, kind]) => kind === 'folder').map(([p]) => p),
    )),
    stat: doubles.fn(async (p: string) => {
      calls.push(`stat:${p}`);
      if (opts.statThrows) throw opts.statThrows;
      const type = disk.get(p);
      return type ? { type, size: 0, mtime: 0, ctime: 0 } : null;
    }),
    trashSystem: doubles.fn(async (p: string) => {
      calls.push(`trashSystem:${p}`);
      if (opts.trashSystemThrows) throw opts.trashSystemThrows;
      const result = opts.trashSystemResult ?? true;
      if (result) removeUnlessStuck(p);
      return result;
    }),
    trashLocal: doubles.fn(async (p: string) => {
      calls.push(`trashLocal:${p}`);
      removeUnlessStuck(p);
      return true;
    }),
    rmdir: doubles.fn(async (p: string, recursive: boolean) => {
      calls.push(`rmdir:${p}:${recursive}`);
      removeUnlessStuck(p);
    }),
    remove: doubles.fn(async (p: string) => {
      calls.push(`remove:${p}`);
      removeUnlessStuck(p);
    }),
  };

  const vault: Record<string, unknown> = {
    adapter,
    getAbstractFileByPath: doubles.fn((p: string) => opts.index?.[p] ?? null),
  };
  if (opts.hasGetConfig !== false) {
    vault.getConfig = doubles.fn((key: string) => (key === 'trashOption' ? opts.trashOption : undefined));
  }
  const fileManager = { trashFile: doubles.fn().mockResolvedValue(undefined) };
  const markOwnEvent = doubles.fn();
  const log = doubles.fn();

  const deps: LocalRemovalDeps = {
    app: { vault, fileManager } as unknown as LocalRemovalDeps['app'],
    stateDB: {
      getAllFiles: () => (opts.trackedFiles ?? []).map((path) => ({ path })),
      getAllDirs: () => (opts.trackedDirs ?? []).map((path) => ({ path })),
    } as unknown as LocalRemovalDeps['stateDB'],
    markOwnEvent,
    logger: { log } as unknown as LocalRemovalDeps['logger'],
  };
  const stillOnDisk = (p: string): string[] =>
    [...disk.keys()].filter((key) => key === p || key.startsWith(`${p}/`));
  return { deps, calls, disk, adapter, fileManager, markOwnEvent, log, stillOnDisk };
}

// Calls that remove something; `stat` is a read and is counted separately.
const removalCalls = (calls: string[]): string[] => calls.filter((c) => !c.startsWith('stat:'));
const markedPaths = (markOwnEvent: Mock): string[] =>
  markOwnEvent.mock.calls.map((c) => c[0] as string).sort();

// `.archive/a` is a folder outside the vault index with tracked children; `.archive/a2` shares its prefix
// but is a sibling, and the separator-aware match must leave it alone.
const FOLDER = '.archive/a';
const FILE = '.archive/f.md';
const FOLDER_DISK: Record<string, Kind> = {
  '.archive': 'folder',
  [FOLDER]: 'folder',
  '.archive/a/n1.md': 'file',
  '.archive/a/sub': 'folder',
  '.archive/a/sub/n2.md': 'file',
  '.archive/a2': 'folder',
  '.archive/a2/x.md': 'file',
};
const TRACKED_FILES = ['.archive/a/n1.md', '.archive/a/sub/n2.md', '.archive/a2/x.md', '.archive/other.md'];
const TRACKED_DIRS = [FOLDER, '.archive/a/sub', '.archive/a2'];
const SUBTREE_MARKS = [FOLDER, '.archive/a/n1.md', '.archive/a/sub', '.archive/a/sub/n2.md'];

describe('readTrashOption', () => {
  const vaultReturning = (value: unknown): VaultArg =>
    ({ getConfig: doubles.fn(() => value) }) as unknown as VaultArg;

  it.each<[string, unknown, TrashOption]>([
    ["'system'", 'system', 'system'],
    ["'local'", 'local', 'local'],
    ["'none'", 'none', 'none'],
    ['undefined', undefined, 'system'],
    ["an unknown string ('weird')", 'weird', 'system'],
    ['null', null, 'system'],
    ['a non-string value', 42, 'system'],
  ])('[SPEC:LTR-1] reads %s as %s', (_label, raw, expected) => {
    expect(readTrashOption(vaultReturning(raw))).toBe(expected);
  });

  it('[SPEC:LTR-1] falls back to the recoverable "system" when the vault has no getConfig', () => {
    expect(readTrashOption({} as unknown as VaultArg)).toBe('system');
  });

  it('[SPEC:LTR-1] asks the vault for the trashOption key', () => {
    const vault = vaultReturning('local');
    readTrashOption(vault);
    expect((vault as unknown as { getConfig: Mock }).getConfig).toHaveBeenCalledWith('trashOption');
  });
});

describe('removeLocalPath — a path outside the vault index', () => {
  const folderCases: Array<[string, TrashOption, boolean, string[]]> = [
    ["'system' and trashSystem succeeds", 'system', true, [`trashSystem:${FOLDER}`]],
    ["'system' and trashSystem declines", 'system', false, [`trashSystem:${FOLDER}`, `trashLocal:${FOLDER}`]],
    ["'local'", 'local', true, [`trashLocal:${FOLDER}`]],
    ["'none'", 'none', true, [`rmdir:${FOLDER}:true`]],
  ];

  it.each(folderCases)(
    '[SPEC:LTR-2] removes an unindexed folder with Deleted files = %s',
    async (_label, option, trashSystemResult, expectedCalls) => {
      const t = build({
        disk: FOLDER_DISK, trashOption: option, trashSystemResult,
        trackedFiles: TRACKED_FILES, trackedDirs: TRACKED_DIRS,
      });

      await expect(removeLocalPath(t.deps, FOLDER, 'folder')).resolves.toBe('removed');

      expect(removalCalls(t.calls)).toEqual(expectedCalls);
      expect(t.fileManager.trashFile).not.toHaveBeenCalled();
      expect(t.stillOnDisk(FOLDER)).toEqual([]);
      expect(t.log).toHaveBeenCalledWith(
        `delete-local: removed outside the vault index (Deleted files: ${option}) → ${FOLDER}`,
      );
    },
  );

  it('[SPEC:LTR-2] marks the folder and every tracked file and folder under it as own events, once each', async () => {
    const t = build({
      disk: FOLDER_DISK, trashOption: 'system',
      trackedFiles: TRACKED_FILES, trackedDirs: TRACKED_DIRS,
    });

    await removeLocalPath(t.deps, FOLDER, 'folder');

    // Not `.archive/a2/...` (a sibling with a shared prefix) and not `.archive/other.md`.
    expect(markedPaths(t.markOwnEvent)).toEqual([...SUBTREE_MARKS].sort());
  });

  it('[SPEC:LTR-2] marks own events before the removal API runs, so the resulting vault events are not fed back', async () => {
    const t = build({
      disk: FOLDER_DISK, trashOption: 'system',
      trackedFiles: TRACKED_FILES, trackedDirs: TRACKED_DIRS,
    });

    await removeLocalPath(t.deps, FOLDER, 'folder');

    const lastMark = Math.max(...t.markOwnEvent.mock.invocationCallOrder);
    expect(t.adapter.trashSystem.mock.invocationCallOrder[0]).toBeGreaterThan(lastMark);
  });

  it('[SPEC:LTR-2] an untracked unindexed folder is still marked and removed', async () => {
    const t = build({ disk: { '.archive': 'folder', [FOLDER]: 'folder' }, trashOption: 'none' });

    await expect(removeLocalPath(t.deps, FOLDER, 'folder')).resolves.toBe('removed');

    expect(markedPaths(t.markOwnEvent)).toEqual([FOLDER]);
    expect(removalCalls(t.calls)).toEqual([`rmdir:${FOLDER}:true`]);
  });

  it("[SPEC:LTR-2] target 'any' removes an unindexed folder the same way", async () => {
    const t = build({
      disk: FOLDER_DISK, trashOption: 'local',
      trackedFiles: TRACKED_FILES, trackedDirs: TRACKED_DIRS,
    });

    await expect(removeLocalPath(t.deps, FOLDER, 'any')).resolves.toBe('removed');

    expect(removalCalls(t.calls)).toEqual([`trashLocal:${FOLDER}`]);
    expect(markedPaths(t.markOwnEvent)).toEqual([...SUBTREE_MARKS].sort());
  });

  const fileCases: Array<[string, TrashOption, boolean, string[]]> = [
    ["'system' and trashSystem succeeds", 'system', true, [`trashSystem:${FILE}`]],
    ["'system' and trashSystem declines", 'system', false, [`trashSystem:${FILE}`, `trashLocal:${FILE}`]],
    ["'local'", 'local', true, [`trashLocal:${FILE}`]],
    ["'none'", 'none', true, [`remove:${FILE}`]],
  ];

  it.each(fileCases)(
    '[SPEC:LTR-2] removes an unindexed file with Deleted files = %s and marks no own event',
    async (_label, option, trashSystemResult, expectedCalls) => {
      const t = build({
        disk: { '.archive': 'folder', [FILE]: 'file' }, trashOption: option, trashSystemResult,
      });

      await expect(removeLocalPath(t.deps, FILE, 'any')).resolves.toBe('removed');

      expect(removalCalls(t.calls)).toEqual(expectedCalls);
      expect(t.markOwnEvent).not.toHaveBeenCalled();
      expect(t.fileManager.trashFile).not.toHaveBeenCalled();
      expect(t.stillOnDisk(FILE)).toEqual([]);
      expect(t.log).toHaveBeenCalledWith(
        `delete-local: removed outside the vault index (Deleted files: ${option}) → ${FILE}`,
      );
    },
  );

  it('[SPEC:LTR-2] an unset or unknown Deleted files value removes through the system trash', async () => {
    const t = build({ disk: FOLDER_DISK, trashOption: 'weird' });

    await removeLocalPath(t.deps, FOLDER, 'folder');

    expect(removalCalls(t.calls)).toEqual([`trashSystem:${FOLDER}`]);
  });

  it('[SPEC:LTR-2] a vault without getConfig removes through the system trash', async () => {
    const t = build({ disk: FOLDER_DISK, hasGetConfig: false });

    await removeLocalPath(t.deps, FOLDER, 'folder');

    expect(removalCalls(t.calls)).toEqual([`trashSystem:${FOLDER}`]);
  });
});

describe('removeLocalPath — nothing to remove, or nothing it may remove', () => {
  it.each<['folder' | 'any']>([['folder'], ['any']])(
    "[SPEC:LTR-3] a path that is not on disk is 'absent' and calls no removal API (target %s)",
    async (target) => {
      const t = build({ disk: { '.archive': 'folder' }, trashOption: 'system' });

      await expect(removeLocalPath(t.deps, FOLDER, target)).resolves.toBe('absent');

      expect(removalCalls(t.calls)).toEqual([]);
      expect(t.fileManager.trashFile).not.toHaveBeenCalled();
      expect(t.markOwnEvent).not.toHaveBeenCalled();
    },
  );

  const unsafePaths = ['../x', '/abs', ''];
  const unsafeCases = unsafePaths.flatMap((p) =>
    (['folder', 'any'] as const).map((target): [string, 'folder' | 'any'] => [p, target]));

  it.each(unsafeCases)(
    "[SPEC:LTR-3] an unsafe path %p is refused as 'absent' before any disk access (target %s)",
    async (path, target) => {
      const t = build({ disk: { '.archive': 'folder', [FOLDER]: 'folder' }, trashOption: 'system' });

      await expect(removeLocalPath(t.deps, path, target)).resolves.toBe('absent');

      expect(t.calls).toEqual([]); // not even a stat
      expect(t.fileManager.trashFile).not.toHaveBeenCalled();
      expect(t.markOwnEvent).not.toHaveBeenCalled();
      expect(t.log).toHaveBeenCalledWith(`delete-local: refused an unsafe path → ${path}`);
    },
  );

  it('[SPEC:LTR-3] a file where a folder was tracked is left alone and the refusal is logged', async () => {
    const t = build({
      disk: { '.archive': 'folder', [FOLDER]: 'file' }, trashOption: 'system',
      trackedDirs: TRACKED_DIRS,
    });

    await expect(removeLocalPath(t.deps, FOLDER, 'folder')).resolves.toBe('absent');

    expect(removalCalls(t.calls)).toEqual([]);
    expect(t.markOwnEvent).not.toHaveBeenCalled();
    expect(t.stillOnDisk(FOLDER)).toEqual([FOLDER]);
    expect(t.log).toHaveBeenCalledWith(
      `delete-local: a file sits where a folder was tracked — not removed → ${FOLDER}`,
    );
  });

  it('[SPEC:LTR-3] an indexed folder goes through fileManager.trashFile with no adapter access', async () => {
    const entry = new TFolder(FOLDER);
    const t = build({
      disk: FOLDER_DISK, trashOption: 'none', index: { [FOLDER]: entry },
      trackedFiles: TRACKED_FILES, trackedDirs: TRACKED_DIRS,
    });

    await expect(removeLocalPath(t.deps, FOLDER, 'folder')).resolves.toBe('removed');

    expect(t.fileManager.trashFile).toHaveBeenCalledTimes(1);
    expect(t.fileManager.trashFile).toHaveBeenCalledWith(entry);
    expect(t.adapter.stat).not.toHaveBeenCalled();
    expect(t.calls).toEqual([]);
    expect(markedPaths(t.markOwnEvent)).toEqual([...SUBTREE_MARKS].sort());
    const lastMark = Math.max(...t.markOwnEvent.mock.invocationCallOrder);
    expect(t.fileManager.trashFile.mock.invocationCallOrder[0]).toBeGreaterThan(lastMark);
  });

  it("[SPEC:LTR-3] an indexed file is 'absent' when the target is a folder, and nothing is trashed", async () => {
    const t = build({
      disk: { '.archive': 'folder', [FILE]: 'file' }, trashOption: 'system',
      index: { [FILE]: new TFile(FILE) },
    });

    await expect(removeLocalPath(t.deps, FILE, 'folder')).resolves.toBe('absent');

    expect(t.fileManager.trashFile).not.toHaveBeenCalled();
    expect(t.calls).toEqual([]);
    expect(t.markOwnEvent).not.toHaveBeenCalled();
  });

  it("[SPEC:LTR-3] an indexed file is trashed through fileManager when the target is 'any'", async () => {
    const entry = new TFile(FILE);
    const t = build({
      disk: { '.archive': 'folder', [FILE]: 'file' }, trashOption: 'system',
      index: { [FILE]: entry },
    });

    await expect(removeLocalPath(t.deps, FILE, 'any')).resolves.toBe('removed');

    expect(t.fileManager.trashFile).toHaveBeenCalledTimes(1);
    expect(t.fileManager.trashFile).toHaveBeenCalledWith(entry);
    expect(t.calls).toEqual([]);
    expect(t.markOwnEvent).not.toHaveBeenCalled();
  });
});

describe('removeLocalPath — a failed removal is never reported as removed', () => {
  it('[SPEC:LTR-4] rejects with the same error when trashSystem throws, with no fallback and no success log', async () => {
    const boom = new Error('trash is unavailable');
    const t = build({ disk: FOLDER_DISK, trashOption: 'system', trashSystemThrows: boom });

    await expect(removeLocalPath(t.deps, FOLDER, 'folder')).rejects.toBe(boom);

    expect(removalCalls(t.calls)).toEqual([`trashSystem:${FOLDER}`]);
    expect(t.log).not.toHaveBeenCalledWith(expect.stringContaining('removed outside the vault index'));
  });

  it('[SPEC:LTR-4] rejects with the same error when stat throws, before any removal API runs', async () => {
    const boom = new Error('EACCES: permission denied');
    const t = build({ disk: FOLDER_DISK, trashOption: 'system', statThrows: boom });

    await expect(removeLocalPath(t.deps, FOLDER, 'folder')).rejects.toBe(boom);

    expect(removalCalls(t.calls)).toEqual([]);
    expect(t.markOwnEvent).not.toHaveBeenCalled();
  });

  it.each<[TrashOption]>([['system'], ['local'], ['none']])(
    '[SPEC:LTR-4] rejects when the folder is still on disk after removal with Deleted files = %s',
    async (option) => {
      const t = build({ disk: FOLDER_DISK, trashOption: option, leavesOnDisk: true });

      await expect(removeLocalPath(t.deps, FOLDER, 'folder')).rejects.toThrow(
        `still on disk after removal (Deleted files: ${option})`,
      );

      expect(t.stillOnDisk(FOLDER)).not.toEqual([]);
      expect(t.log).not.toHaveBeenCalledWith(expect.stringContaining('removed outside the vault index'));
    },
  );

  it('[SPEC:LTR-4] rejects when trashSystem reports success but the file is still on disk', async () => {
    const t = build({
      disk: { '.archive': 'folder', [FILE]: 'file' }, trashOption: 'system',
      trashSystemResult: true, leavesOnDisk: true,
    });

    await expect(removeLocalPath(t.deps, FILE, 'any')).rejects.toThrow(
      'still on disk after removal (Deleted files: system)',
    );
  });

  it('[SPEC:LTR-4] a retry after the failure succeeds once the path can be removed (self-healing)', async () => {
    const disk: Record<string, Kind> = { '.archive': 'folder', [FOLDER]: 'folder', '.archive/a/n1.md': 'file' };
    const stuck = build({ disk, trashOption: 'system', leavesOnDisk: true });
    await expect(removeLocalPath(stuck.deps, FOLDER, 'folder')).rejects.toThrow('still on disk');

    const healthy = build({ disk, trashOption: 'system' });
    await expect(removeLocalPath(healthy.deps, FOLDER, 'folder')).resolves.toBe('removed');
    expect(healthy.stillOnDisk(FOLDER)).toEqual([]);
  });
});
