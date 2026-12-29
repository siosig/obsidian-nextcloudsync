// Issue #15: a background sync must not evict the user's open note. A physical delete+recreate (write-tmp -> remove ->
// rename) is reported by Obsidian as the file closing (empty pane); see
// tests/b2-nextcloud-ui/scenarios/activeLeafSurvivesSync.b2.test.ts. When the target is open in a leaf, LocalAdapter
// must update it in place via Vault.modify/modifyBinary; otherwise (or with no Workspace injected) the tmp-write ->
// remove -> rename atomicity must run completely unchanged.
import { describe, it, expect, doubles, type Mock } from '../../testkit';
import { LocalAdapter } from '../../../src/data/LocalAdapter';
import { DataAdapter, FileView, TFile, Vault, Workspace } from 'obsidian';

// TFile double (the real TFile has no public constructor usable from test code).
function makeTFile(path: string): TFile {
  return { path } as unknown as TFile;
}

function makeAdapter() {
  const files = new Map<string, string | ArrayBuffer>();
  const adapter = {
    mkdir: doubles.fn(async () => undefined),
    write: doubles.fn(async (p: string, d: string) => { files.set(p, d); }),
    writeBinary: doubles.fn(async (p: string, d: ArrayBuffer) => { files.set(p, d); }),
    exists: doubles.fn(async (p: string) => files.has(p)),
    remove: doubles.fn(async (p: string) => { files.delete(p); }),
    rename: doubles.fn(async (from: string, to: string) => {
      files.set(to, files.get(from)!);
      files.delete(from);
    }),
    stat: doubles.fn(async (p: string) => {
      const v = files.get(p);
      if (v === undefined) return null;
      return { size: typeof v === 'string' ? v.length : v.byteLength, mtime: 0 };
    }),
  } as unknown as DataAdapter;
  return { adapter, files };
}

// Workspace double whose single leaf shows `openPath` (or no leaf if null). FileView is abstract and its constructor
// takes a WorkspaceLeaf, so the instance is built via its prototype; LocalAdapter's `instanceof FileView` check only
// needs the prototype chain to match.
function makeWorkspace(openPath: string | null, file: TFile | null): Workspace {
  const view = Object.create(FileView.prototype) as FileView;
  view.file = openPath ? file : null;
  const leaves = openPath ? [{ view }] : [];
  return {
    iterateAllLeaves: (callback: (leaf: { view: FileView }) => void) => leaves.forEach(callback),
  } as unknown as Workspace;
}

function makeVault(file: TFile): { vault: Vault; modify: Mock; modifyBinary: Mock } {
  const modify = doubles.fn(async () => undefined);
  const modifyBinary = doubles.fn(async () => undefined);
  const vault = {
    adapter: undefined as unknown as DataAdapter,
    getAbstractFileByPath: () => file,
    // Deferred leaves carry no FileView, so the open-file lookup resolves the path through the Vault.
    getFileByPath: (p: string) => (p === file.path ? file : null),
    getFiles: () => [file],
    trash: doubles.fn(),
    modify,
    modifyBinary,
  } as unknown as Vault;
  return { vault, modify, modifyBinary };
}

describe('[OL-1] text file open -> in-place vault.modify, no delete event', () => {
  it('applies the update via vault.modify and never touches adapter.remove/adapter.rename', async () => {
    const path = 'Notes/open.md';
    const file = makeTFile(path);
    const { adapter } = makeAdapter();
    const { vault, modify } = makeVault(file);
    const workspace = makeWorkspace(path, file);
    const local = new LocalAdapter(adapter, vault, workspace);

    await local.atomicWrite(path, 'remote content');

    expect(modify).toHaveBeenCalledWith(file, 'remote content');
    expect(adapter.remove).not.toHaveBeenCalled();
    expect(adapter.rename).not.toHaveBeenCalled();
    expect(adapter.write).not.toHaveBeenCalled();
  });
});

describe('[SPEC:OL-2] binary file open -> in-place vault.modifyBinary, no delete event', () => {
  it('applies the update via vault.modifyBinary and never touches adapter.remove/adapter.rename', async () => {
    const path = 'attachments/open.png';
    const file = makeTFile(path);
    const { adapter } = makeAdapter();
    const { vault, modifyBinary } = makeVault(file);
    const workspace = makeWorkspace(path, file);
    const local = new LocalAdapter(adapter, vault, workspace);
    const data = new ArrayBuffer(4);

    await local.atomicWriteBinary(path, data);

    expect(modifyBinary).toHaveBeenCalledWith(file, data);
    expect(adapter.remove).not.toHaveBeenCalled();
    expect(adapter.rename).not.toHaveBeenCalled();
    expect(adapter.writeBinary).not.toHaveBeenCalled();
  });
});

// Workspace double whose single leaf holds `openPath` but is DEFERRED: since Obsidian 1.7.2 (`WorkspaceLeaf.isDeferred`)
// a background leaf carries a DeferredView, so `view instanceof FileView` is false even though the file IS open. The
// identity is still recoverable from `getViewState().state.file`.
function makeDeferredWorkspace(openPath: string): Workspace {
  const leaf = {
    view: { getViewType: () => 'markdown' } as Record<string, unknown>, // stands in for DeferredView
    isDeferred: true,
    getViewState: () => ({ type: 'markdown', state: { file: openPath } }),
  };
  return {
    iterateAllLeaves: (callback: (leaf: unknown) => void) => [leaf].forEach(callback),
  } as unknown as Workspace;
}

// Issue #32: since Obsidian 1.7.2 a background leaf carries a DeferredView, so recognising an open file only via
// `view instanceof FileView` classified a note in an inactive tab as "not open" and took the destructive tmp-write ->
// remove -> rename path, whose remove() makes Obsidian drop the leaf back to the previous note. Detection also
// consults the leaf's serialized view state.
describe('[SPEC:OL-4] file open in a DEFERRED (background) leaf -> must still update in place (issue #32)', () => {
  it('applies the update via vault.modify and never touches adapter.remove/adapter.rename', async () => {
    const path = 'Notes/background-tab.md';
    const file = makeTFile(path);
    const { adapter, files } = makeAdapter();
    files.set(path, 'old content');
    const { vault, modify } = makeVault(file);
    const workspace = makeDeferredWorkspace(path);
    const local = new LocalAdapter(adapter, vault, workspace);

    await local.atomicWrite(path, 'remote content');

    expect(modify).toHaveBeenCalledWith(file, 'remote content');
    expect(adapter.remove).not.toHaveBeenCalled();
    expect(adapter.rename).not.toHaveBeenCalled();
  });

  // Binary attachments share the same detection, so a deferred image/PDF tab is covered too.
  it('applies a binary update via vault.modifyBinary for a deferred leaf', async () => {
    const path = 'attachments/background.png';
    const file = makeTFile(path);
    const { adapter, files } = makeAdapter();
    files.set(path, new ArrayBuffer(2));
    const { vault, modifyBinary } = makeVault(file);
    const workspace = makeDeferredWorkspace(path);
    const local = new LocalAdapter(adapter, vault, workspace);
    const data = new ArrayBuffer(4);

    await local.atomicWriteBinary(path, data);

    expect(modifyBinary).toHaveBeenCalledWith(file, data);
    expect(adapter.remove).not.toHaveBeenCalled();
    expect(adapter.rename).not.toHaveBeenCalled();
  });

  // Guard against over-matching: a deferred leaf holding some OTHER note must not divert the write
  // for this path away from the atomic tmp-write path.
  it('leaves the atomic tmp-write path in place when the deferred leaf holds a different file', async () => {
    const path = 'Notes/target.md';
    const file = makeTFile(path);
    const { adapter, files } = makeAdapter();
    files.set(path, 'old content');
    const { vault, modify } = makeVault(file);
    const workspace = makeDeferredWorkspace('Notes/some-other-tab.md');
    const local = new LocalAdapter(adapter, vault, workspace);

    await local.atomicWrite(path, 'new content');

    expect(modify).not.toHaveBeenCalled();
    expect(adapter.remove).toHaveBeenCalledWith(path);
    expect(adapter.rename).toHaveBeenCalled();
    expect(files.get(path)).toBe('new content');
  });

  // A deferred leaf whose state path is a folder (or a since-deleted file) resolves to null via
  // getFileByPath; that must fall through rather than be treated as an open file.
  it('falls through to the atomic tmp-write path when the deferred path does not resolve to a file', async () => {
    const path = 'Notes/unresolvable.md';
    const other = makeTFile('Notes/elsewhere.md');
    const { adapter, files } = makeAdapter();
    files.set(path, 'old content');
    const { vault, modify } = makeVault(other); // getFileByPath only resolves 'Notes/elsewhere.md'
    const workspace = makeDeferredWorkspace(path);
    const local = new LocalAdapter(adapter, vault, workspace);

    await local.atomicWrite(path, 'new content');

    expect(modify).not.toHaveBeenCalled();
    expect(adapter.remove).toHaveBeenCalledWith(path);
    expect(files.get(path)).toBe('new content');
  });
});

describe('[SPEC:OL-3] not-open file (or no workspace injected) -> existing tmp-write/remove/rename path, no vault.modify', () => {
  it('falls back to the atomic tmp-write path when no Workspace is injected at all', async () => {
    const path = 'Notes/no-workspace.md';
    const { adapter, files } = makeAdapter();
    files.set(path, 'old content');
    const local = new LocalAdapter(adapter); // workspace omitted entirely, as in existing callers

    await local.atomicWrite(path, 'new content');

    expect(adapter.remove).toHaveBeenCalledWith(path);
    expect(adapter.rename).toHaveBeenCalled();
    expect(files.get(path)).toBe('new content');
  });

  it('falls back to the atomic tmp-write path when a Workspace is injected but the path is not open', async () => {
    const path = 'Notes/not-open.md';
    const file = makeTFile(path);
    const { adapter, files } = makeAdapter();
    files.set(path, 'old content');
    const { vault, modify } = makeVault(file);
    const workspace = makeWorkspace(null, null); // no leaf open anywhere
    const local = new LocalAdapter(adapter, vault, workspace);

    await local.atomicWrite(path, 'new content');

    expect(modify).not.toHaveBeenCalled();
    expect(adapter.remove).toHaveBeenCalledWith(path);
    expect(adapter.rename).toHaveBeenCalled();
    expect(files.get(path)).toBe('new content');
  });

  it('falls back to the atomic tmp-write path for atomicWriteBinary when the path is not open', async () => {
    const path = 'attachments/not-open.png';
    const file = makeTFile(path);
    const { adapter, files } = makeAdapter();
    files.set(path, new ArrayBuffer(2));
    const { vault, modifyBinary } = makeVault(file);
    const workspace = makeWorkspace(null, null);
    const local = new LocalAdapter(adapter, vault, workspace);
    const data = new ArrayBuffer(4);

    await local.atomicWriteBinary(path, data);

    expect(modifyBinary).not.toHaveBeenCalled();
    expect(adapter.remove).toHaveBeenCalledWith(path);
    expect(adapter.rename).toHaveBeenCalled();
    expect((files.get(path) as ArrayBuffer).byteLength).toBe(4);
  });
});

describe('[SPEC:MT-2] open file -> the requested mtime is passed to vault.modify/modifyBinary', () => {
  const T = Date.UTC(2020, 0, 1);
  type Opts = { mtime?: number } | undefined;

  it('atomicWrite(p, text, T) passes { mtime: T } as the third argument of vault.modify', async () => {
    const path = 'Notes/open.md';
    const file = makeTFile(path);
    const { adapter } = makeAdapter();
    const { vault, modify } = makeVault(file);
    const local = new LocalAdapter(adapter, vault, makeWorkspace(path, file));

    await local.atomicWrite(path, 'remote content', T);

    expect((modify.mock.calls[0] as unknown[])[2] as Opts).toEqual({ mtime: T });
    expect(adapter.write).not.toHaveBeenCalled();
  });

  it('atomicWriteBinary(p, data, T) passes { mtime: T } as the third argument of vault.modifyBinary', async () => {
    const path = 'attachments/open.png';
    const file = makeTFile(path);
    const { adapter } = makeAdapter();
    const { vault, modifyBinary } = makeVault(file);
    const local = new LocalAdapter(adapter, vault, makeWorkspace(path, file));

    await local.atomicWriteBinary(path, new ArrayBuffer(4), T);

    expect((modifyBinary.mock.calls[0] as unknown[])[2] as Opts).toEqual({ mtime: T });
    expect(adapter.writeBinary).not.toHaveBeenCalled();
  });

  it('a deferred (background) leaf also receives the mtime', async () => {
    const path = 'Notes/deferred.md';
    const file = makeTFile(path);
    const { adapter } = makeAdapter();
    const { vault, modify } = makeVault(file);
    const local = new LocalAdapter(adapter, vault, makeDeferredWorkspace(path));

    await local.atomicWrite(path, 'remote content', T);

    expect((modify.mock.calls[0] as unknown[])[2] as Opts).toEqual({ mtime: T });
  });

  it.each([
    ['omitted', undefined],
    ['zero', 0],
  ])('text write with mtime %s passes no mtime to vault.modify', async (_label, mtime) => {
    const path = 'Notes/open.md';
    const file = makeTFile(path);
    const { adapter } = makeAdapter();
    const { vault, modify } = makeVault(file);
    const local = new LocalAdapter(adapter, vault, makeWorkspace(path, file));

    if (mtime === undefined) await local.atomicWrite(path, 'remote content');
    else await local.atomicWrite(path, 'remote content', mtime);

    const opts = (modify.mock.calls[0] as unknown[])[2] as Opts;
    expect(opts?.mtime).toBeUndefined();
  });

  it.each([
    ['omitted', undefined],
    ['zero', 0],
  ])('binary write with mtime %s passes no mtime to vault.modifyBinary', async (_label, mtime) => {
    const path = 'attachments/open.png';
    const file = makeTFile(path);
    const { adapter } = makeAdapter();
    const { vault, modifyBinary } = makeVault(file);
    const local = new LocalAdapter(adapter, vault, makeWorkspace(path, file));

    if (mtime === undefined) await local.atomicWriteBinary(path, new ArrayBuffer(4));
    else await local.atomicWriteBinary(path, new ArrayBuffer(4), mtime);

    const opts = (modifyBinary.mock.calls[0] as unknown[])[2] as Opts;
    expect(opts?.mtime).toBeUndefined();
  });
});
