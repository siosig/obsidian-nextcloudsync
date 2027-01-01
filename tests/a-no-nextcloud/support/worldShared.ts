// The fakes that engineHarness.ts, oversizeWorld.ts and rangedWorld.ts have in common: the text codecs, the StateDB
// adapter, and the parts of the local adapter and of `app` that a Map-backed vault answers.
import { DataAdapter } from 'obsidian';
import { doubles } from '../../testkit';
import { TFile } from './obsidian';

export const enc = new TextEncoder();
export const dec = new TextDecoder();
export const toBuf = (s: string): ArrayBuffer => enc.encode(s).buffer as ArrayBuffer;

export interface Entry { body: string; mtime: number }

export function makeStateAdapter(): DataAdapter {
  const store: Record<string, string> = {};
  return {
    read: doubles.fn(async (p: string) => store[p] ?? ''),
    write: doubles.fn(async (p: string, d: string) => { store[p] = d; }),
    exists: doubles.fn(async (p: string) => p in store),
    remove: doubles.fn(async (p: string) => { delete store[p]; }),
    rename: doubles.fn(async (f: string, t: string) => { store[t] = store[f]; delete store[f]; }),
    stat: doubles.fn(), list: doubles.fn(), readBinary: doubles.fn(), writeBinary: doubles.fn(),
  } as unknown as DataAdapter;
}

/** The file operations of the local adapter over `vault`; every write goes through `store`. */
export function vaultFileMethods(
  vault: Map<string, Entry>,
  sizeOf: (p: string) => number,
  store: (p: string, data: string, mtime?: number) => void,
) {
  return {
    list: doubles.fn(async () => ({ files: [], folders: [] })),
    stat: doubles.fn(async (p: string) => (vault.has(p) ? { size: sizeOf(p), mtime: vault.get(p)!.mtime } : null)),
    exists: doubles.fn(async (p: string) => vault.has(p)),
    read: doubles.fn(async (p: string) => vault.get(p)?.body ?? ''),
    readBinary: doubles.fn(async (p: string) => toBuf(vault.get(p)?.body ?? '')),
    atomicWrite: doubles.fn(async (p: string, d: string, m?: number) => { store(p, d, m); }),
    atomicWriteBinary: doubles.fn(async (p: string, d: ArrayBuffer, m?: number) => { store(p, dec.decode(d), m); }),
    writeBinary: doubles.fn(async (p: string, d: ArrayBuffer) => { store(p, dec.decode(d)); }),
    remove: doubles.fn(async (p: string) => { vault.delete(p); }),
  };
}

/** The `app` handed to SyncEngine: the vault and file manager calls it makes, answered from `vault`. */
export function fakeApp(vault: Map<string, Entry>, configDir: string) {
  return {
    vault: {
      adapter: {
        exists: doubles.fn(async (p: string) => vault.has(p)),
        remove: doubles.fn(async (p: string) => { vault.delete(p); }),
        mkdir: doubles.fn(async () => undefined),
      },
      getAbstractFileByPath: (p: string) => (vault.has(p) ? new TFile(p) : null),
      getAllFolders: () => [],
      configDir,
    },
    fileManager: { trashFile: doubles.fn(async (f: TFile) => { vault.delete(f.path); }) },
  };
}
