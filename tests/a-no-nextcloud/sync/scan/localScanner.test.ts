// Direct tests for LocalScanner; only the dirsOut block at the end carries [SPEC:...] tags (EXCL-HARD-1
// and CSF-12 are claimed by the SyncEngine-level suites, which also prove the wiring). Vault.getFiles() omits EVERY dot-prefixed path
// while adapter.list() includes them, so the scanner walks both; "simplifying" it onto the Vault index
// alone would silently stop syncing every dotfile. These tests exist so that regression cannot pass unnoticed.
import { describe, it, expect, doubles } from '../../../testkit';
import { LocalScanner, LocalScanDeps } from '../../../../src/sync/scan/LocalScanner';

type Dir = { files: string[]; folders: string[] };

interface FakeFs {
  // What Vault.getFiles() reports: never a dot path.
  vault: Array<{ path: string; size: number; mtime: number }>;
  // What adapter.list() reports, keyed by directory ('' is the vault root).
  dirs: Record<string, Dir>;
  // Sizes for adapter-listed files; anything missing here stats as null.
  stats: Record<string, { size: number; mtime: number }>;
}

function build(fs: FakeFs, over: Partial<LocalScanDeps> = {}) {
  const listCalls: string[] = [];
  const deps: LocalScanDeps = {
    localAdapter: {
      listVaultFiles: () => fs.vault,
      list: async (dir: string) => {
        listCalls.push(dir);
        const d = fs.dirs[dir];
        if (!d) throw new Error(`ENOENT: ${dir}`);
        return d;
      },
      stat: async (p: string) => fs.stats[p] ?? null,
    } as unknown as LocalScanDeps['localAdapter'],
    isSystemExcluded: () => false,
    isUnderConfigDir: (p) => p === '.obsidian' || p.startsWith('.obsidian/'),
    enumerateIncludedConfigPaths: async () => [],
    ...over,
  };
  return { scanner: new LocalScanner(deps), listCalls };
}

// A vault with one ordinary note, one root dotfile, and one dot folder holding a note.
const FS: FakeFs = {
  vault: [{ path: 'notes/a.md', size: 10, mtime: 1 }],
  dirs: {
    '': { files: ['.env', 'notes/a.md'], folders: ['.archive', '.obsidian', 'notes'] },
    '.archive': { files: ['.archive/old.md'], folders: ['.archive/deep'] },
    '.archive/deep': { files: ['.archive/deep/older.md'], folders: [] },
  },
  stats: {
    '.env': { size: 2, mtime: 2 },
    '.archive/old.md': { size: 3, mtime: 3 },
    '.archive/deep/older.md': { size: 4, mtime: 4 },
  },
};

describe('LocalScanner.scanLocalFiles', () => {
  it('returns Vault-tracked files with their stats', async () => {
    const { scanner } = build(FS);
    expect((await scanner.scanLocalFiles()).get('notes/a.md')).toEqual({ size: 10, mtime: 1 });
  });

  it('recovers the dot paths the Vault index omits, recursively', async () => {
    const found = await (build(FS).scanner.scanLocalFiles());
    expect(found.get('.env')).toEqual({ size: 2, mtime: 2 });
    expect(found.get('.archive/old.md')).toEqual({ size: 3, mtime: 3 });
    expect(found.get('.archive/deep/older.md')).toEqual({ size: 4, mtime: 4 });
  });

  it('does not walk ordinary folders with the adapter — that is what the Vault index is for', async () => {
    const { scanner, listCalls } = build(FS);
    await scanner.scanLocalFiles();
    // The root has to be listed to find the dot entries; 'notes' must not be.
    expect(listCalls).toContain('');
    expect(listCalls).not.toContain('notes');
  });

  it('leaves the config folder to the config-sync route rather than walking into it', async () => {
    const { scanner, listCalls } = build(FS);
    await scanner.scanLocalFiles();
    expect(listCalls).not.toContain('.obsidian');
  });

  it('injects the config paths the caller reports as included', async () => {
    const { scanner } = build(
      { ...FS, stats: { ...FS.stats, '.obsidian/bookmarks.json': { size: 9, mtime: 9 } } },
      { enumerateIncludedConfigPaths: async () => ['.obsidian/bookmarks.json'] },
    );
    expect((await scanner.scanLocalFiles()).get('.obsidian/bookmarks.json')).toEqual({ size: 9, mtime: 9 });
  });

  it('drops an included config path that no longer exists on disk', async () => {
    const { scanner } = build(FS, { enumerateIncludedConfigPaths: async () => ['.obsidian/gone.json'] });
    expect((await scanner.scanLocalFiles()).has('.obsidian/gone.json')).toBe(false);
  });

  it('honours system exclusion on both routes', async () => {
    const { scanner } = build(FS, { isSystemExcluded: (p) => p === 'notes/a.md' || p === '.env' });
    const found = await scanner.scanLocalFiles();
    expect(found.has('notes/a.md')).toBe(false);
    expect(found.has('.env')).toBe(false);
  });

  it('skips an excluded dot folder whole rather than descending into it', async () => {
    // This is why .git does not cost a full-tree walk on every scan.
    const { scanner, listCalls } = build(FS, { isSystemExcluded: (p) => p === '.archive' });
    const found = await scanner.scanLocalFiles();
    expect(listCalls).not.toContain('.archive');
    expect(found.has('.archive/old.md')).toBe(false);
  });

  it('survives an unreadable root instead of failing the whole scan', async () => {
    // A vault whose root cannot be listed still yields its Vault-tracked files.
    const { scanner } = build({ ...FS, dirs: {} });
    expect((await scanner.scanLocalFiles()).has('notes/a.md')).toBe(true);
  });

  it('survives an unreadable subdirectory, keeping what it already collected', async () => {
    const partial: FakeFs = { ...FS, dirs: { '': FS.dirs[''], '.archive': FS.dirs['.archive'] } };
    const found = await build(partial).scanner.scanLocalFiles();
    expect(found.get('.archive/old.md')).toEqual({ size: 3, mtime: 3 });
    expect(found.has('.archive/deep/older.md')).toBe(false);
  });
});

describe('LocalScanner.collectLocalStats', () => {
  it('fills the caller\'s map with the same two routes', async () => {
    const out = new Map<string, { size: number; mtime: number }>();
    await build(FS).scanner.collectLocalStats(out);
    expect(out.get('notes/a.md')).toEqual({ size: 10, mtime: 1 });
    expect(out.get('.env')).toEqual({ size: 2, mtime: 2 });
  });

  it('does NOT inject config paths — that is the caller\'s job on this route', async () => {
    const enumerateIncludedConfigPaths = doubles.fn(async () => ['.obsidian/bookmarks.json']);
    const out = new Map<string, { size: number; mtime: number }>();
    await build(FS, { enumerateIncludedConfigPaths }).scanner.collectLocalStats(out);
    expect(enumerateIncludedConfigPaths).not.toHaveBeenCalled();
    expect(out.has('.obsidian/bookmarks.json')).toBe(false);
  });

  it('adds to what the map already holds rather than replacing it', async () => {
    const out = new Map([['seeded.md', { size: 1, mtime: 1 }]]);
    await build(FS).scanner.collectLocalStats(out);
    expect(out.has('seeded.md')).toBe(true);
    expect(out.has('notes/a.md')).toBe(true);
  });
});

// --- dirsOut: the folders the dot walk found (docs/spec.md §8a.1) ---------------------------------------------
// Unlike the suites above, these carry [SPEC:...] tags. The fake adapter here records the order of every list()
// and stat() call, and can be told to fail a given directory with a given message.
type Stats = Map<string, { size: number; mtime: number }>;
type Route = (scanner: LocalScanner, dirsOut?: Set<string>) => Promise<Stats>;

// Both public entry points, adapted to one shape so a test can run against each.
const ROUTES: Array<[string, Route]> = [
  ['scanLocalFiles', (scanner, dirsOut) => scanner.scanLocalFiles(dirsOut)],
  ['collectLocalStats', async (scanner, dirsOut) => {
    const out: Stats = new Map();
    await scanner.collectLocalStats(out, dirsOut);
    return out;
  }],
];

// System exclusion as the real policy sees it for this fixture: .git whole, and one nested folder of .tooling.
const isExcluded = (p: string): boolean =>
  p === '.git' || p.startsWith('.git/') || p === '.tooling/cache' || p.startsWith('.tooling/cache/');

function buildDot(fs: FakeFs, over: Partial<LocalScanDeps> = {}, failing: Record<string, string> = {}) {
  // One ordered log of 'list:<dir>' and 'stat:<path>' entries.
  const calls: string[] = [];
  const deps: LocalScanDeps = {
    localAdapter: {
      listVaultFiles: () => fs.vault,
      list: async (dir: string) => {
        calls.push(`list:${dir}`);
        const message = failing[dir];
        if (message !== undefined) throw new Error(message);
        const d = fs.dirs[dir];
        if (!d) throw new Error(`ENOENT: ${dir}`);
        return d;
      },
      stat: async (p: string) => {
        calls.push(`stat:${p}`);
        return fs.stats[p] ?? null;
      },
    } as unknown as LocalScanDeps['localAdapter'],
    isSystemExcluded: isExcluded,
    isUnderConfigDir: (p) => p === '.obsidian' || p.startsWith('.obsidian/'),
    enumerateIncludedConfigPaths: async () => [],
    ...over,
  };
  const listed = (): string[] => calls.filter((c) => c.startsWith('list:')).map((c) => c.slice('list:'.length));
  return { scanner: new LocalScanner(deps), calls, listed };
}

function captureLogger() {
  const logs: string[] = [];
  return { logs, logger: { log: doubles.fn(async (m: string) => { logs.push(m); }) } };
}

// Dot folders at several depths: .archive (nested, with a dot folder inside a dot folder), .tooling (a clean
// parent holding one system-excluded child), .git (excluded whole), plus an ordinary folder that merely
// contains a dot folder (Example/.hidden, out of the walk's scope) and the config folder.
const DOT_FS: FakeFs = {
  vault: [
    { path: 'notes/a.md', size: 10, mtime: 1 },
    { path: 'Example/b.md', size: 11, mtime: 1 },
  ],
  dirs: {
    '': { files: ['.env'], folders: ['.archive', '.tooling', '.git', 'Example', '.obsidian', 'notes'] },
    '.archive': { files: ['.archive/old.md'], folders: ['.archive/skills', '.archive/x'] },
    '.archive/skills': { files: [], folders: ['.archive/skills/a'] },
    '.archive/skills/a': { files: ['.archive/skills/a/s.md'], folders: [] },
    '.archive/x': { files: [], folders: ['.archive/x/.y'] },
    '.archive/x/.y': { files: ['.archive/x/.y/z.md'], folders: [] },
    '.tooling': { files: ['.tooling/t.txt'], folders: ['.tooling/cache'] },
    '.tooling/cache': { files: ['.tooling/cache/c.bin'], folders: [] },
    '.git': { files: ['.git/HEAD'], folders: ['.git/objects'] },
    '.git/objects': { files: [], folders: [] },
    Example: { files: ['Example/b.md'], folders: ['Example/.hidden'] },
    'Example/.hidden': { files: ['Example/.hidden/h.md'], folders: [] },
    '.obsidian': { files: [], folders: ['.obsidian/themes'] },
    '.obsidian/themes': { files: [], folders: [] },
  },
  stats: {
    '.env': { size: 2, mtime: 2 },
    '.archive/old.md': { size: 3, mtime: 3 },
    '.archive/skills/a/s.md': { size: 4, mtime: 4 },
    '.archive/x/.y/z.md': { size: 5, mtime: 5 },
    '.tooling/t.txt': { size: 6, mtime: 6 },
  },
};

// Every dot folder the walk keeps: all of .archive's tree and .tooling itself, but not .tooling/cache.
const DOT_DIRS = ['.archive', '.archive/skills', '.archive/skills/a', '.archive/x', '.archive/x/.y', '.tooling'];

// A vault with no dot folder at all (one root dotfile, so the walk still stats something).
const PLAIN_FS: FakeFs = {
  vault: [{ path: 'notes/a.md', size: 10, mtime: 1 }],
  dirs: {
    '': { files: ['.env', 'notes/a.md'], folders: ['notes'] },
  },
  stats: { '.env': { size: 2, mtime: 2 } },
};

describe('LocalScanner dirsOut', () => {
  it('[SPEC:LDE-12] scanLocalFiles(dirsOut) records every walked dot folder and skips excluded, config and nested-dot ones', async () => {
    const dirsOut = new Set<string>();
    const { scanner, listed } = buildDot(DOT_FS);
    const found = await scanner.scanLocalFiles(dirsOut);

    expect([...dirsOut].sort()).toEqual([...DOT_DIRS].sort());
    for (const p of ['.git', '.git/objects', '.tooling/cache', '.obsidian', 'Example', 'Example/.hidden']) {
      expect(dirsOut.has(p)).toBe(false);
    }
    // The walk really reached the deepest folder, and none of the excluded or out-of-scope ones was listed.
    expect(listed()).toContain('.archive/x/.y');
    for (const p of ['.git', '.git/objects', '.tooling/cache', 'Example/.hidden', '.obsidian', '.obsidian/themes']) {
      expect(listed()).not.toContain(p);
    }
    expect(found.get('.archive/x/.y/z.md')).toEqual({ size: 5, mtime: 5 });
  });

  it('[SPEC:LDE-12] scanLocalFiles(dirsOut) hands the same set to the config-folder enumeration', async () => {
    const dirsOut = new Set<string>();
    const enumerateIncludedConfigPaths = doubles.fn(async (out?: Set<string>) => {
      out?.add('.obsidian/themes/Minimal');
      return [] as string[];
    });
    await buildDot(DOT_FS, { enumerateIncludedConfigPaths }).scanner.scanLocalFiles(dirsOut);

    expect(enumerateIncludedConfigPaths).toHaveBeenCalledTimes(1);
    expect(enumerateIncludedConfigPaths).toHaveBeenCalledWith(dirsOut);
    expect(dirsOut.has('.obsidian/themes/Minimal')).toBe(true);
  });

  it('[SPEC:LDE-12] collectLocalStats(out, dirsOut) records the same folders as scanLocalFiles(dirsOut)', async () => {
    const viaScan = new Set<string>();
    await buildDot(DOT_FS).scanner.scanLocalFiles(viaScan);

    const viaCollect = new Set<string>();
    const { scanner, listed } = buildDot(DOT_FS);
    await scanner.collectLocalStats(new Map(), viaCollect);

    expect([...viaCollect].sort()).toEqual([...DOT_DIRS].sort());
    expect([...viaCollect].sort()).toEqual([...viaScan].sort());
    for (const p of ['.git', '.git/objects', '.tooling/cache', 'Example/.hidden']) {
      expect(listed()).not.toContain(p);
    }
  });

  it.each(ROUTES)('[SPEC:LDE-12] %s without dirsOut does not throw and returns the same stats as with it', async (_name, run) => {
    const withoutSet = buildDot(DOT_FS);
    const withSet = buildDot(DOT_FS);
    const dirsOut = new Set<string>();

    const plain = await run(withoutSet.scanner);
    const recorded = await run(withSet.scanner, dirsOut);

    expect(plain.size).toBeGreaterThan(0);
    expect(plain).toEqual(recorded);
    // dirsOut was not a no-op in the comparison run, so the equality above is not vacuous.
    expect(dirsOut.size).toBe(DOT_DIRS.length);
  });

  it.each(ROUTES)('[SPEC:LDE-12] %s keeps walking when a subdirectory cannot be listed, and logs why', async (_name, run) => {
    const { logs, logger } = captureLogger();
    const dirsOut = new Set<string>();
    const { scanner } = buildDot(DOT_FS, { logger }, { '.archive/skills': 'EACCES: permission denied' });

    const found = await run(scanner, dirsOut);

    expect(logs).toEqual(['local-scan: cannot list .archive/skills — skipped: EACCES: permission denied']);
    // The unreadable folder is known from its parent's listing; what is under it is not.
    expect(dirsOut.has('.archive/skills')).toBe(true);
    expect(dirsOut.has('.archive/skills/a')).toBe(false);
    expect(found.has('.archive/skills/a/s.md')).toBe(false);
    // Its siblings and the other dot folders were still walked.
    expect([...dirsOut].sort()).toEqual(['.archive', '.archive/skills', '.archive/x', '.archive/x/.y', '.tooling']);
    expect(found.get('.archive/x/.y/z.md')).toEqual({ size: 5, mtime: 5 });
    expect(found.get('.tooling/t.txt')).toEqual({ size: 6, mtime: 6 });
  });

  it.each(ROUTES)('[SPEC:LDE-12] %s returns without throwing when the vault root cannot be listed, and logs why', async (_name, run) => {
    const { logs, logger } = captureLogger();
    const dirsOut = new Set<string>();
    const { scanner } = buildDot(DOT_FS, { logger }, { '': 'EIO: i/o error' });

    const found = await run(scanner, dirsOut);

    expect(logs).toEqual(['local-scan: cannot list (vault root) — skipped: EIO: i/o error']);
    expect(dirsOut.size).toBe(0);
    // The Vault-tracked files survive: only the dot walk is lost.
    expect(found.get('notes/a.md')).toEqual({ size: 10, mtime: 1 });
  });

  describe.each(ROUTES)('%s', (_name, run) => {
    it.each<[string, FakeFs, string[]]>([
      ['a vault with dot folders', DOT_FS, DOT_DIRS],
      ['a vault without dot folders', PLAIN_FS, []],
    ])('[SPEC:LDE-8] passing dirsOut changes neither the list/stat calls nor the stats — %s', async (_label, fs, expectedDirs) => {
      const without = buildDot(fs);
      const withSet = buildDot(fs);
      const dirsOut = new Set<string>();

      const plain = await run(without.scanner);
      const recorded = await run(withSet.scanner, dirsOut);

      // Same calls, same arguments, same order; and the comparison is not over an empty log.
      expect(without.calls).toContain('list:');
      expect(withSet.calls).toEqual(without.calls);
      expect(recorded).toEqual(plain);
      expect([...dirsOut].sort()).toEqual([...expectedDirs].sort());
    });
  });
});
