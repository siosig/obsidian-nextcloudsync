// An in-memory disk behind Obsidian's DataAdapter whose vault-root names resolve the way a case-insensitive file system
// resolves them: `.GIT` reaches the entry listed as `.git`. `ignorable` adds a rule `canonicalName` does not model
// (default: the soft hyphen U+00AD), so a test can reach a protected entry through a spelling only the file system
// resolves, and a composed and a decomposed spelling are one name. A listing always shows the exact spelling of an entry, never the spelling a caller used.
import { DataAdapter } from 'obsidian';

export const SOFT_HYPHEN = '\u00ad';

export interface AliasingDisk {
  adapter: DataAdapter;
  /** Exact path -> kind. */
  nodes: Map<string, 'file' | 'folder'>;
  contents: Map<string, string>;
  /** Every change made through the adapter, in order: `write:<exact path>`, `mkdir:<exact path>`, ... */
  mutations: string[];
  /** Calls made through the adapter, by method name. */
  calls: { exists: number; list: number };
  addFile(path: string, content?: string): void;
  addFolder(path: string): void;
  /** The exact path a caller's path reaches. */
  resolve(path: string): string;
}

export function makeAliasingDisk(opts: { ignorable?: RegExp } = {}): AliasingDisk {
  const ignorable = opts.ignorable ?? new RegExp(SOFT_HYPHEN, 'g');
  const nodes = new Map<string, 'file' | 'folder'>();
  const contents = new Map<string, string>();
  const mutations: string[] = [];
  const calls = { exists: 0, list: 0 };
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const fold = (name: string): string => name.replace(ignorable, '').normalize('NFC').toUpperCase().toLowerCase();
  const rootEntries = (): string[] => [...nodes.keys()].filter((p) => !p.includes('/'));

  const resolve = (path: string): string => {
    const slash = path.indexOf('/');
    const first = slash < 0 ? path : path.slice(0, slash);
    const rest = slash < 0 ? '' : path.slice(slash);
    if (first === '' || nodes.has(first)) return path;
    const hit = rootEntries().find((e) => fold(e) === fold(first));
    return hit === undefined ? path : hit + rest;
  };

  const parentOf = (p: string): string => p.slice(0, Math.max(p.lastIndexOf('/'), 0));
  const requireParent = (p: string): void => {
    const parent = parentOf(p);
    if (parent !== '' && !nodes.has(parent)) throw new Error(`ENOENT: no parent folder for ${p}`);
  };
  const putFile = (p: string, data: string): void => {
    const r = resolve(p);
    requireParent(r);
    nodes.set(r, 'file');
    contents.set(r, data);
  };
  const dropTree = (r: string): void => {
    for (const key of [...nodes.keys()]) {
      if (key === r || key.startsWith(`${r}/`)) { nodes.delete(key); contents.delete(key); }
    }
  };
  const isRoot = (p: string): boolean => p === '' || p === '/';

  const adapter = {
    exists: async (p: string): Promise<boolean> => { calls.exists++; return nodes.has(resolve(p)); },
    stat: async (p: string) => {
      const r = resolve(p);
      const kind = nodes.get(r);
      if (!kind) return null;
      return { type: kind, ctime: 1, mtime: 1, size: kind === 'file' ? enc.encode(contents.get(r) ?? '').length : 0 };
    },
    list: async (p: string): Promise<{ files: string[]; folders: string[] }> => {
      calls.list++;
      const dir = isRoot(p) ? '' : resolve(p);
      const files: string[] = [];
      const folders: string[] = [];
      for (const [path, kind] of nodes) {
        if (parentOf(path) !== dir || (dir === '' && path.includes('/'))) continue;
        (kind === 'file' ? files : folders).push(path);
      }
      return { files, folders };
    },
    read: async (p: string): Promise<string> => contents.get(resolve(p)) ?? '',
    readBinary: async (p: string): Promise<ArrayBuffer> => enc.encode(contents.get(resolve(p)) ?? '').buffer as ArrayBuffer,
    write: async (p: string, data: string): Promise<void> => { putFile(p, data); mutations.push(`write:${resolve(p)}`); },
    writeBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
      putFile(p, dec.decode(data));
      mutations.push(`write:${resolve(p)}`);
    },
    appendBinary: async (p: string, data: ArrayBuffer): Promise<void> => {
      const r = resolve(p);
      putFile(p, (contents.get(r) ?? '') + dec.decode(data));
      mutations.push(`append:${r}`);
    },
    mkdir: async (p: string): Promise<void> => {
      const parts = resolve(p).split('/');
      for (let i = 0; i < parts.length; i++) {
        const prefix = parts.slice(0, i + 1).join('/');
        if (!nodes.has(prefix)) nodes.set(prefix, 'folder');
      }
      mutations.push(`mkdir:${resolve(p)}`);
    },
    remove: async (p: string): Promise<void> => { const r = resolve(p); dropTree(r); mutations.push(`remove:${r}`); },
    rmdir: async (p: string): Promise<void> => { const r = resolve(p); dropTree(r); mutations.push(`rmdir:${r}`); },
    trashSystem: async (p: string): Promise<boolean> => { const r = resolve(p); dropTree(r); mutations.push(`trash:${r}`); return true; },
    trashLocal: async (p: string): Promise<void> => { const r = resolve(p); dropTree(r); mutations.push(`trash:${r}`); },
    rename: async (from: string, to: string): Promise<void> => {
      const src = resolve(from);
      const dst = resolve(to);
      requireParent(dst);
      const kind = nodes.get(src);
      if (!kind) throw new Error(`ENOENT: ${from}`);
      nodes.delete(src);
      nodes.set(dst, kind);
      const data = contents.get(src);
      if (data !== undefined) { contents.delete(src); contents.set(dst, data); }
      mutations.push(`rename:${src}>${dst}`);
    },
  } as unknown as DataAdapter;

  return {
    adapter, nodes, contents, mutations, calls, resolve,
    addFile: (path, content = '') => { nodes.set(path, 'file'); contents.set(path, content); },
    addFolder: (path) => { nodes.set(path, 'folder'); },
  };
}
