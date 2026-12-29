// In-memory Obsidian App/Vault/DataAdapter for SyncEngine tests. Folders exist implicitly as ancestors of files
// and explicitly via mkdir/seedFolder; trashing a folder removes its whole subtree.
// Like the real Obsidian, the vault index (getFiles, getAllFolders, getAbstractFileByPath) never lists a path
// that has a dot-prefixed segment; only the adapter (the disk) sees those paths.
import { App, DataAdapter, TFile, TFolder, Vault } from 'obsidian';
import { hasDotSegment } from '../../../src/sync/policy';

interface Entry { data: ArrayBuffer; mtime: number; ctime: number; }
interface WriteOpts { mtime?: number; ctime?: number }

const enc = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer as ArrayBuffer;
const dec = (a: ArrayBuffer): string => new TextDecoder().decode(a);

// The real obsidian TFolder has no public constructor, but the b1 obsidian mock provides one;
// `instanceof TFolder` in SyncEngine.pruneEmptyLocalDirs requires a genuine mock instance, so
// construct via the runtime class while satisfying the compile-time (real) types with a cast.
const TFolderCtor = TFolder as unknown as { new (path: string): TFolder };
const mkFolder = (path: string): TFolder => new TFolderCtor(path);
// Same for files: the deletion path trashes only a genuine `TFile` and removes anything else outright, so a
// plain object here would make every plugin deletion bypass the trash.
const TFileCtor = TFile as unknown as { new (path: string): TFile };
const mkFile = (path: string): TFile => new TFileCtor(path);

function ancestorsOf(path: string): string[] {
  const out: string[] = [];
  let i = path.indexOf('/');
  while (i >= 0) { out.push(path.slice(0, i)); i = path.indexOf('/', i + 1); }
  return out;
}

export class FakeVault {
  private readonly store = new Map<string, Entry>();
  private readonly explicitFolders = new Set<string>();
  private readonly trashed = new Set<string>();
  readonly adapter: DataAdapter;
  readonly vault: Vault;
  readonly app: App;

  constructor() {
    const store = this.store;
    const explicitFolders = this.explicitFolders;
    const trashed = this.trashed;
    const self = this;

    // options.ctime when given; otherwise an overwrite keeps the existing entry's ctime and a new file gets the write time.
    const ctimeFor = (p: string, options?: WriteOpts): number => options?.ctime ?? store.get(p)?.ctime ?? Date.now();

    const addAncestors = (p: string): void => { for (const a of ancestorsOf(p)) explicitFolders.add(a); };

    // Removes a file, or a folder with everything below it, and records each removed file and the path itself as
    // trashed. The one removal behind fileManager.trashFile, adapter.trashSystem and adapter.trashLocal.
    const trashTree = (p: string): void => {
      if (store.has(p)) { trashed.add(p); store.delete(p); return; }
      const prefix = `${p}/`;
      for (const f of [...store.keys()]) if (f === p || f.startsWith(prefix)) { trashed.add(f); store.delete(f); }
      for (const d of [...explicitFolders]) if (d === p || d.startsWith(prefix)) explicitFolders.delete(d);
      explicitFolders.delete(p);
      trashed.add(p);
    };

    this.adapter = {
      async read(p: string): Promise<string> {
        const e = store.get(p);
        if (!e) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
        return dec(e.data);
      },
      async write(p: string, d: string, options?: WriteOpts): Promise<void> { addAncestors(p); store.set(p, { data: enc(d), mtime: options?.mtime ?? Date.now(), ctime: ctimeFor(p, options) }); },
      async readBinary(p: string): Promise<ArrayBuffer> {
        const e = store.get(p);
        if (!e) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
        return e.data;
      },
      async writeBinary(p: string, d: ArrayBuffer, options?: WriteOpts): Promise<void> { addAncestors(p); store.set(p, { data: d, mtime: options?.mtime ?? Date.now(), ctime: ctimeFor(p, options) }); },
      // Appends bytes to the body (creating the file when absent), applying the options like writeBinary (ranged-download staging).
      async appendBinary(p: string, d: ArrayBuffer, options?: WriteOpts): Promise<void> {
        const e = store.get(p);
        addAncestors(p);
        const merged = new Uint8Array((e?.data.byteLength ?? 0) + d.byteLength);
        if (e) merged.set(new Uint8Array(e.data), 0);
        merged.set(new Uint8Array(d), e?.data.byteLength ?? 0);
        store.set(p, {
          data: merged.buffer as ArrayBuffer,
          mtime: options?.mtime ?? Date.now(),
          ctime: ctimeFor(p, options),
        });
      },
      // Appends to the body (creating the file when absent) and applies the options' ctime / mtime like the real adapter.
      async append(p: string, d: string, options?: WriteOpts): Promise<void> {
        const e = store.get(p);
        addAncestors(p);
        const body = enc(d);
        const merged = new Uint8Array((e?.data.byteLength ?? 0) + body.byteLength);
        if (e) merged.set(new Uint8Array(e.data), 0);
        merged.set(new Uint8Array(body), e?.data.byteLength ?? 0);
        store.set(p, {
          data: merged.buffer as ArrayBuffer,
          mtime: options?.mtime ?? Date.now(),
          ctime: ctimeFor(p, options),
        });
      },
      async exists(p: string): Promise<boolean> { return store.has(p) || self.folderExists(p); },
      async remove(p: string): Promise<void> { store.delete(p); explicitFolders.delete(p); },
      async rename(from: string, to: string): Promise<void> {
        const e = store.get(from);
        if (e) { addAncestors(to); store.set(to, e); store.delete(from); }
      },
      // Like the real adapter: a file or a folder answers with its `type`, and only an absent path answers null.
      async stat(p: string): Promise<{ type: 'file' | 'folder'; size: number; mtime: number; ctime: number } | null> {
        const e = store.get(p);
        if (e) return { type: 'file', size: e.data.byteLength, mtime: e.mtime, ctime: e.ctime };
        return self.folderExists(p) ? { type: 'folder', size: 0, mtime: 0, ctime: 0 } : null;
      },
      // The system trash always succeeds here: the path and everything below it are removed and recorded as trashed.
      async trashSystem(p: string): Promise<boolean> { trashTree(p); return true; },
      // The vault's own `.trash` folder: the same removal, and the content then sits under `.trash/` (a folder the
      // vault index never lists and sync never touches).
      async trashLocal(p: string): Promise<void> {
        const prefix = `${p}/`;
        const movedFiles = [...store.entries()].filter(([f]) => f === p || f.startsWith(prefix));
        const movedFolders = new Set([...explicitFolders].filter((d) => d === p || d.startsWith(prefix)));
        if (self.folderExists(p)) movedFolders.add(p);
        trashTree(p);
        for (const [f, e] of movedFiles) { addAncestors(`.trash/${f}`); store.set(`.trash/${f}`, e); }
        for (const d of movedFolders) { explicitFolders.add(`.trash/${d}`); addAncestors(`.trash/${d}`); }
      },
      // A permanent removal: the folder and everything below it go, and nothing is recorded as trashed. A folder
      // with content is refused unless `recursive`, like the real adapter.
      async rmdir(p: string, recursive: boolean): Promise<void> {
        const prefix = `${p}/`;
        const hasContent = [...store.keys()].some((f) => f.startsWith(prefix))
          || [...explicitFolders].some((d) => d.startsWith(prefix));
        if (hasContent && !recursive) throw Object.assign(new Error(`ENOTEMPTY: ${p}`), { code: 'ENOTEMPTY' });
        self.deleteLocalTree(p);
      },
      // Full vault-relative paths of the immediate children of `path` (mirrors Obsidian's adapter.list).
      async list(path: string): Promise<{ files: string[]; folders: string[] }> {
        const prefix = path ? `${path}/` : '';
        const files = new Set<string>();
        const folders = new Set<string>();
        const immediate = (full: string): string | null => {
          if (!full.startsWith(prefix)) return null;
          const rest = full.slice(prefix.length);
          if (rest === '') return null;
          const slash = rest.indexOf('/');
          return slash >= 0 ? prefix + rest.slice(0, slash) : full;
        };
        for (const f of store.keys()) {
          const child = immediate(f);
          if (child === null) continue;
          if (child === f) files.add(child); else folders.add(child);
        }
        for (const d of self.allFolderPaths()) {
          const child = immediate(d);
          if (child !== null) folders.add(child);
        }
        return { files: [...files], folders: [...folders] };
      },
      async mkdir(p: string): Promise<void> { explicitFolders.add(p); addAncestors(p); },
    } as unknown as DataAdapter;

    this.vault = {
      adapter: this.adapter,
      getFiles(): TFile[] {
        return [...store.entries()]
          .filter(([p]) => !hasDotSegment(p) && !p.endsWith('.ncs.tmp') && !p.endsWith('.nextcloudsync.tmp'))
          .map(([p, e]) => ({ path: p, stat: { ctime: e.ctime, mtime: e.mtime, size: e.data.byteLength } } as unknown as TFile));
      },
      getAllFolders(): TFolder[] {
        return [...self.allFolderPaths()].filter((p) => !hasDotSegment(p)).map((p) => mkFolder(p));
      },
      getAbstractFileByPath(p: string): TFile | TFolder | null {
        if (hasDotSegment(p)) return null;
        if (store.has(p)) return mkFile(p);
        if (self.folderExists(p)) return mkFolder(p);
        return null;
      },
      async trash(file: TFile): Promise<void> { trashed.add(file.path); store.delete(file.path); },
    } as unknown as Vault;

    this.app = {
      vault: this.vault,
      fileManager: {
        async trashFile(file: TFile | TFolder): Promise<void> { trashTree(file.path); },
      },
      saveLocalStorage(): void { /* no-op */ },
      loadLocalStorage(): string | null { return null; },
    } as unknown as App;
  }

  // Explicit folders (mkdir/seedFolder) plus every ancestor of every file.
  private allFolderPaths(): Set<string> {
    const set = new Set<string>(this.explicitFolders);
    for (const f of this.store.keys()) for (const a of ancestorsOf(f)) set.add(a);
    set.delete('');
    return set;
  }

  folderExists(path: string): boolean { return this.allFolderPaths().has(path); }

  seedLocal(path: string, content: string): void {
    for (const a of ancestorsOf(path)) this.explicitFolders.add(a);
    const now = Date.now();
    this.store.set(path, { data: enc(content), mtime: now, ctime: now });
  }
  seedFolder(path: string): void { this.explicitFolders.add(path); for (const a of ancestorsOf(path)) this.explicitFolders.add(a); }
  setCtime(path: string, ctimeMs: number): void { const e = this.store.get(path); if (e) e.ctime = ctimeMs; }
  getCtime(path: string): number | undefined { return this.store.get(path)?.ctime; }
  readLocal(path: string): string | null { const e = this.store.get(path); return e ? dec(e.data) : null; }
  localExists(path: string): boolean { return this.store.has(path); }
  isTrashed(path: string): boolean { return this.trashed.has(path); }
  // Makes trashing fail for these paths and for every folder that contains one of them (a folder cannot be
  // removed while an entry in it cannot); returns the function that restores normal trashing.
  failTrashFor(paths: readonly string[]): () => void {
    const fm = this.app.fileManager as unknown as { trashFile: (file: TFile | TFolder) => Promise<void> };
    const original = fm.trashFile;
    fm.trashFile = async (file: TFile | TFolder): Promise<void> => {
      const prefix = `${file.path}/`;
      if (paths.some((p) => p === file.path || p.startsWith(prefix))) throw new Error('trash failed');
      return original(file);
    };
    return () => { fm.trashFile = original; };
  }
  deleteLocalTree(path: string): void {
    const prefix = `${path}/`;
    for (const f of [...this.store.keys()]) if (f === path || f.startsWith(prefix)) this.store.delete(f);
    for (const d of [...this.explicitFolders]) if (d === path || d.startsWith(prefix)) this.explicitFolders.delete(d);
  }
}
