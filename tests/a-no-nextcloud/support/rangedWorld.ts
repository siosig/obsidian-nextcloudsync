// A Map-backed vault and a fake server that answers range requests, wired into a real SyncEngine, for the request
// ceiling tests (docs/spec.md §9.4b). Every file body is a string; local and remote entries share one mtime unless a test
// sets another, so only the ceiling decides how a file travels.
//
// The fake server follows the range protocol of the contracts: a probe asks `bytes=0-1`, a block request asks one block,
// If-Match is compared with the current ETag, and a fault or a server mode can break any answer after that.
import { DataAdapter } from 'obsidian';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { StateDB } from '../../../src/data/StateDB';
import { tmpPathFor } from '../../../src/data/LocalAdapter';
import type { StagingWriter } from '../../../src/data/LocalAdapter';
import type { RangeResponse } from '../../../src/network/IWebDAVClient';
import { DEFAULT_SETTINGS, DavSyncSettings, FileState, RemoteFileInfo } from '../../../src/types';
import { sha256 } from '../../../src/util/hash';
import { rangeBlockBytes } from '../../../src/util/limits';
import { Notice, TFile } from './obsidian';

const enc = new TextEncoder();
const dec = new TextDecoder();
const toBuf = (s: string): ArrayBuffer => enc.encode(s).buffer as ArrayBuffer;
const byteLength = (s: string): number => enc.encode(s).length;

/** 0.001 MB = 1048.576 bytes: the ceiling is floor(0.001 x 1048576) = 1048 bytes, and so are the blocks and the chunks. */
export const CEILING_MB = 0.001;
/** 3000 bytes, over the ceiling: three blocks of 1048, 1048 and 904 bytes. */
export const OVER = 'r'.repeat(3000);
/** 1048 bytes, exactly the ceiling: not over it. */
export const AT = 'a'.repeat(1048);
/** A small file kept on both sides by default; the support probe asks it for bytes 0-1. */
export const PROBE_PATH = 'probe.md';
export const PROBE_BODY = 'probe-body';
export const CONFIG_DIR = '.obsidian';

/** The plugin folder of the world; the device id handed to StateDB is 'dev1'. Tests that build their own state files (the crash guard) put them here. */
export const PLUGIN_DIR = `${CONFIG_DIR}/plugins/nextcloud-sync`;
const MTIME = 1_000;
const UPLOADED_MTIME = 9_000;
// The probe asks bytes 0-1 (two bytes), which no block request can equal: a block is at least 1048 bytes here.
const PROBE_START = 0;
const PROBE_END_INCLUSIVE = 1;

export interface Entry { body: string; mtime: number }

/** How the fake server answers a range request. */
export type ServerMode =
  | 'ranges' // 206 with the requested bytes and a correct Content-Range
  | 'ignore-range' // 200: the Range header is ignored
  | 'content-encoding' // 206 with Content-Encoding: gzip
  | 'bad-content-range' // 206 whose Content-Range names another range
  | 'stale-412'; // 412 even when the ETag is the current one

/**
 * One-shot breakage of a block request. `atBlock` is 0-based and counts blocks of the transfer (start / block size); the
 * probe request is not a block. A fault fires on the first matching request and is then used up, so the next sync is clean.
 */
export type RangeFault =
  | { atBlock: number; kind: 'status'; status: number } // that status, empty body
  | { atBlock: number; kind: 'short' } // 206 whose body is one byte short
  | { atBlock: number; kind: 'change-remote'; body: string } // the remote file changes just before this block is answered
  | { atBlock: number; kind: 'total-mismatch' }; // 206 whose Content-Range total is one more than the real size

/** What the server received. `bytes` is the body that travelled: the response of a GET or RANGE, the request of a PUT or CHUNK. */
export interface RecordedRequest {
  kind: 'GET' | 'RANGE' | 'PUT' | 'CHUNK';
  path: string;
  /** `bytes=<start>-<end>`, as on the wire. */
  range?: string;
  /** The If-Match header as on the wire, quotes included. */
  ifMatch?: string;
  bytes?: number;
}

/** A tracked file: the body is what the last sync left on both sides. The remote id defaults to its SHA-256. */
export interface StateSeed {
  path: string;
  body: string;
  remoteId?: string;
  idType?: FileState['idType'];
}

export interface RangedWorldInput {
  /** Local files `[path, body]`; the probe file is added unless listed. */
  vault?: Array<[string, string]>;
  /** Remote files `[path, body]`; the probe file is added unless listed. */
  remote?: Array<[string, string]>;
  /** Tracked files. Any entry makes the engine take the incremental path. */
  state?: StateSeed[];
  /** Defaults to `maxRequestSizeMB: CEILING_MB`, `maxFileSizeMB: 0` and `syncOnWifiOnly: false`. */
  settings?: Partial<DavSyncSettings>;
  /** Defaults to 'ranges'. */
  serverMode?: ServerMode;
  faults?: RangeFault[];
  /** The remote ETags are weak (`W/"..."`). */
  weakEtag?: boolean;
  /** The listing carries no SHA-256 checksum. */
  noChecksum?: boolean;
  /** Defaults to true. */
  isNextcloud?: boolean;
  /** Defaults to false. */
  hasAccountDav?: boolean;
  /** Laid over the options handed to SyncEngine, e.g. `{ baseStore, historyStore }`. */
  engineOptions?: Record<string, unknown>;
}

const stripEtag = (etag: string): string => etag.replace(/^W\//i, '').replace(/^"|"$/g, '');
const quoteEtag = (etag: string): string => `"${etag.replace(/^"|"$/g, '')}"`;

function stateAdapter(): DataAdapter {
  const store: Record<string, string> = {};
  return {
    read: jest.fn(async (p: string) => store[p] ?? ''),
    write: jest.fn(async (p: string, d: string) => { store[p] = d; }),
    exists: jest.fn(async (p: string) => p in store),
    remove: jest.fn(async (p: string) => { delete store[p]; }),
    rename: jest.fn(async (f: string, t: string) => { store[t] = store[f]; delete store[f]; }),
    stat: jest.fn(), list: jest.fn(), readBinary: jest.fn(), writeBinary: jest.fn(),
  } as unknown as DataAdapter;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export async function buildRangedWorld(input: RangedWorldInput = {}) {
  const vault = new Map<string, Entry>((input.vault ?? []).map(([p, body]) => [p, { body, mtime: MTIME }]));
  const remote = new Map<string, Entry>((input.remote ?? []).map(([p, body]) => [p, { body, mtime: MTIME }]));
  if (!vault.has(PROBE_PATH)) vault.set(PROBE_PATH, { body: PROBE_BODY, mtime: MTIME });
  if (!remote.has(PROBE_PATH)) remote.set(PROBE_PATH, { body: PROBE_BODY, mtime: MTIME });

  const stateDB = new StateDB(stateAdapter(), PLUGIN_DIR, 'dev1');
  await stateDB.load();
  for (const seed of input.state ?? []) {
    const hash = await sha256(toBuf(seed.body));
    const size = byteLength(seed.body);
    stateDB.setFile({
      path: seed.path, localHash: hash, remoteId: seed.remoteId ?? hash, idType: seed.idType ?? 'sha256', size, mtime: MTIME,
      remoteFileId: `fid-${seed.path}`, isConflicted: false, localMtime: MTIME, localSize: size, remoteMtime: MTIME,
    });
  }

  const requests: RecordedRequest[] = [];
  let serverMode: ServerMode = input.serverMode ?? 'ranges';
  const pendingFaults: RangeFault[] = [...(input.faults ?? [])];

  // The ETag follows the content: a new body gets the next generation, whoever changed it (an upload, a fault, or a test
  // writing the `remote` map). An upload bumps it even when the bytes are the same, as a real server does.
  const generations = new Map<string, { body: string; gen: number }>();
  const bumpGeneration = (path: string): void => {
    const seen = generations.get(path);
    const body = remote.get(path)?.body ?? '';
    generations.set(path, { body, gen: (seen?.gen ?? 0) + 1 });
  };
  const etagOf = (path: string, e: Entry): string => {
    let seen = generations.get(path);
    if (!seen) {
      seen = { body: e.body, gen: 1 };
      generations.set(path, seen);
    } else if (seen.body !== e.body) {
      seen.body = e.body;
      seen.gen += 1;
    }
    const strong = `"${path}-v${seen.gen}"`;
    return input.weakEtag ? `W/${strong}` : strong;
  };

  const sizeOf = (p: string): number => byteLength(vault.get(p)!.body);
  const store = (p: string, data: string, mtime?: number): void => {
    vault.set(p, { body: data, mtime: mtime ?? Date.now() });
  };

  // Staging files of ranged downloads: tmp path -> the blocks appended so far. A committed or discarded one is gone.
  const staging = new Map<string, Uint8Array[]>();
  const beginStaging = jest.fn(async (target: string, mtime?: number, _ctime?: number): Promise<StagingWriter> => {
    const tmpPath = tmpPathFor(target);
    let started = false;
    let finished = false;
    const assertOpen = (): void => {
      if (finished) throw new Error(`staging already finished: ${target}`);
    };
    return {
      tmpPath,
      append: async (block: ArrayBuffer): Promise<void> => {
        assertOpen();
        const copy = new Uint8Array(block.slice(0));
        // The first block starts the temp file over (a leftover of an interrupted transfer is overwritten).
        if (!started) staging.set(tmpPath, [copy]);
        else staging.get(tmpPath)!.push(copy);
        started = true;
      },
      discard: async (): Promise<void> => {
        finished = true;
        if (started) staging.delete(tmpPath);
      },
      // remove target -> rename -> size check, as LocalAdapter does: a size mismatch is reported after the rename.
      commit: async (expectedSize: number): Promise<void> => {
        assertOpen();
        finished = true;
        const bytes = concat(started ? staging.get(tmpPath)! : []);
        staging.delete(tmpPath);
        store(target, dec.decode(bytes), mtime !== undefined && mtime > 0 ? mtime : undefined);
        if (bytes.length !== expectedSize) {
          throw new Error(`write-back verification failed for ${target}: expected ${expectedSize} bytes, found ${bytes.length}`);
        }
      },
    };
  });

  const localAdapter = {
    listVaultFiles: jest.fn(() => [...vault.keys()].filter(p => !p.startsWith('.'))
      .map(p => ({ path: p, size: sizeOf(p), mtime: vault.get(p)!.mtime }))),
    list: jest.fn(async () => ({ files: [], folders: [] })),
    stat: jest.fn(async (p: string) => (vault.has(p) ? { size: sizeOf(p), mtime: vault.get(p)!.mtime } : null)),
    exists: jest.fn(async (p: string) => vault.has(p)),
    read: jest.fn(async (p: string) => vault.get(p)?.body ?? ''),
    readBinary: jest.fn(async (p: string) => toBuf(vault.get(p)?.body ?? '')),
    atomicWrite: jest.fn(async (p: string, d: string, m?: number) => { store(p, d, m); }),
    atomicWriteBinary: jest.fn(async (p: string, d: ArrayBuffer, m?: number) => { store(p, dec.decode(d), m); }),
    writeBinary: jest.fn(async (p: string, d: ArrayBuffer) => { store(p, dec.decode(d)); }),
    remove: jest.fn(async (p: string) => { vault.delete(p); }),
    removeTmp: jest.fn(async (p: string) => { staging.delete(p); }),
    beginStaging,
    ignore: jest.fn(),
  };

  const remoteInfo = async (path: string, e: Entry): Promise<RemoteFileInfo> => ({
    path, fileId: `fid-${path}`, checksum: input.noChecksum ? null : await sha256(toBuf(e.body)), etag: etagOf(path, e),
    size: byteLength(e.body), lastModified: e.mtime,
  });
  const listing = async (): Promise<RemoteFileInfo[]> =>
    Promise.all([...remote.entries()].map(([p, e]) => remoteInfo(p, e)));

  // The first not-yet-used fault for this block of a block request; the probe never takes one.
  const takeFault = (start: number, endInclusive: number, settings: DavSyncSettings): RangeFault | undefined => {
    if (start === PROBE_START && endInclusive === PROBE_END_INCLUSIVE) return undefined;
    const block = Math.floor(start / rangeBlockBytes(settings.maxRequestSizeMB));
    const at = pendingFaults.findIndex(f => f.atBlock === block);
    return at < 0 ? undefined : pendingFaults.splice(at, 1)[0];
  };

  const settings: DavSyncSettings = {
    ...DEFAULT_SETTINGS, maxRequestSizeMB: CEILING_MB, maxFileSizeMB: 0, syncOnWifiOnly: false, ...input.settings,
  };

  const getRange = jest.fn(async (path: string, start: number, endInclusive: number, etag: string): Promise<RangeResponse> => {
    // The contract's caller guarantees: bytes=0-0 is never sent (sabre/dav reads it as the whole range).
    if (start < 0 || endInclusive < 1 || endInclusive < start) {
      throw new Error(`invalid range request: bytes=${start}-${endInclusive}`);
    }
    const req: RecordedRequest = { kind: 'RANGE', path, range: `bytes=${start}-${endInclusive}`, ifMatch: quoteEtag(etag), bytes: 0 };
    requests.push(req);
    const reply = (
      status: number, body: ArrayBuffer = new ArrayBuffer(0), contentRange: string | null = null, contentEncoding: string | null = null,
    ): RangeResponse => {
      req.bytes = body.byteLength;
      return { status, contentRange, contentEncoding, body };
    };

    const before = remote.get(path);
    if (!before) return reply(404);
    const fault = takeFault(start, endInclusive, settings);
    if (fault?.kind === 'status') return reply(fault.status);
    if (fault?.kind === 'change-remote') remote.set(path, { body: fault.body, mtime: UPLOADED_MTIME });
    const current = remote.get(path)!;

    if (serverMode === 'stale-412') return reply(412);
    if (stripEtag(etag) !== stripEtag(etagOf(path, current))) return reply(412);
    if (serverMode === 'ignore-range') return reply(200);

    const bytes = enc.encode(current.body);
    const total = bytes.length;
    if (start >= total) return reply(416);
    const end = Math.min(endInclusive, total - 1);
    let body = bytes.slice(start, end + 1);
    let contentRange = `bytes ${start}-${end}/${total}`;
    if (serverMode === 'bad-content-range') contentRange = `bytes ${start + 1}-${end + 1}/${total}`;
    if (fault?.kind === 'short') body = body.slice(0, body.length - 1);
    if (fault?.kind === 'total-mismatch') contentRange = `bytes ${start}-${end}/${total + 1}`;
    return reply(206, body.buffer as ArrayBuffer, contentRange, serverMode === 'content-encoding' ? 'gzip' : null);
  });

  const client = {
    getRootEtag: jest.fn(async (): Promise<string | null> => null),
    getFiles: jest.fn((): Promise<RemoteFileInfo[]> => listing()),
    getDirectories: jest.fn(async () => []),
    getSyncToken: jest.fn(async (): Promise<string | null> => null),
    remoteExists: jest.fn(async (p: string) => remote.has(p)),
    statFile: jest.fn(async (p: string): Promise<RemoteFileInfo | null> => {
      const e = remote.get(p);
      return e ? remoteInfo(p, e) : null;
    }),
    uploadFile: jest.fn(async (
      p: string, data: ArrayBuffer, mtime?: number, opts?: { ifMatchEtag?: string | null },
    ): Promise<void> => {
      requests.push({ kind: 'PUT', path: p, bytes: data.byteLength, ...(opts?.ifMatchEtag ? { ifMatch: quoteEtag(opts.ifMatchEtag) } : {}) });
      remote.set(p, { body: dec.decode(data), mtime: mtime ?? UPLOADED_MTIME });
      bumpGeneration(p);
    }),
    uploadChunked: jest.fn(async (
      p: string, data: ArrayBuffer, chunkSizeBytes: number, opts?: { mtime?: number },
    ): Promise<void> => {
      for (let sent = 0; sent < data.byteLength; sent += chunkSizeBytes) {
        requests.push({ kind: 'CHUNK', path: p, bytes: Math.min(chunkSizeBytes, data.byteLength - sent) });
      }
      remote.set(p, { body: dec.decode(data), mtime: opts?.mtime ?? UPLOADED_MTIME });
      bumpGeneration(p);
    }),
    deleteFile: jest.fn(async () => undefined),
    createDirectory: jest.fn(async () => undefined),
    isRemoteDirEmpty: jest.fn(async () => true),
    recalcChecksum: jest.fn(async () => null),
    downloadFile: jest.fn(async (p: string): Promise<ArrayBuffer> => {
      const body = toBuf(remote.get(p)?.body ?? '');
      requests.push({ kind: 'GET', path: p, bytes: body.byteLength });
      return body;
    }),
    getRange,
  };

  const app = {
    vault: {
      adapter: {
        exists: jest.fn(async (p: string) => vault.has(p)),
        remove: jest.fn(async (p: string) => { vault.delete(p); }),
        mkdir: jest.fn(async () => undefined),
      },
      getAbstractFileByPath: (p: string) => (vault.has(p) ? new TFile(p) : null),
      getAllFolders: () => [],
      configDir: CONFIG_DIR,
    },
    fileManager: { trashFile: jest.fn(async (f: TFile) => { vault.delete(f.path); }) },
  };

  const logs: string[] = [];
  const logger = {
    log: jest.fn(async (message: string) => { logs.push(message); }),
  };
  const statusBar = { setStatus: jest.fn(), setProgress: jest.fn(), setSyncComplete: jest.fn() };
  const features = { isNextcloud: input.isNextcloud ?? true, hasAccountDav: input.hasAccountDav ?? false };
  const engine = new SyncEngine({
    app, settings, localAdapter, stateDB, statusBar, logger,
    webdavFactory: { createClient: jest.fn(async () => ({ client, features })) },
    pluginDir: PLUGIN_DIR, configDir: CONFIG_DIR,
    ...input.engineOptions,
  } as never);

  return {
    engine, stateDB, settings, vault, remote, client, localAdapter, requests, logs,
    notices: (): Array<{ message: string; timeout?: number }> => Notice.instances,
    /** The temp paths of staging files that were neither committed nor discarded. */
    stagingLeft: (): string[] => [...staging.keys()],
    // "Sync now": the manual trigger.
    manual: async (): Promise<void> => { await engine.syncManual({ manual: true }); await stateDB.flush(); },
    // Startup sync: no argument, the automatic trigger (src/main.ts).
    automatic: async (): Promise<void> => { await engine.syncManual(); await stateDB.flush(); },
    /** From now on `getRange` answers as `mode` says (requests already answered are not affected). */
    setServerMode: (mode: ServerMode): void => { serverMode = mode; },
  };
}

export type RangedWorld = Awaited<ReturnType<typeof buildRangedWorld>>;
