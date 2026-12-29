// A "processing" marker around files over the request ceiling, kept in a file on this device (docs/spec.md §9.4c).
// The marker is written before such a file is handled and cleared after. A marker found at startup means the app
// stopped while handling that version of the file; two stops on the same version leave the file out of the sync.
// The guard never throws into the sync: an unusable state file starts empty and a failed save is only logged.
import type { DataAdapter } from 'obsidian';
import type { FileLogger } from '../../util/FileLogger';
import type { CrashDirection, CrashEntry, CrashRecord } from '../../types';
import { exceedsRequestCeiling } from '../../util/limits';
import { isExternalPath } from '../../util/externalPath';

/** Persisted shape; version 1. */
export interface CrashGuardFile {
  version: 1;
  inFlight: CrashEntry | null;
  crashes: CrashRecord[];
}

/** A path and version that stopped the app this many times is left out of the sync. */
export const CRASH_QUARANTINE_COUNT = 2;

export function crashGuardPath(pluginDir: string, deviceId: string): string {
  return `${pluginDir}/crash-guard-${deviceId}.json`;
}

/**
 * The entry for one over-limit file, or null when no guard applies (ceiling <= 0, or no known side over it).
 * direction: 'down' when local is null, 'up' when remote is null, otherwise 'both'.
 * version: `r=${remote?.etag || '-'};l=${local ? `${local.size}:${Math.trunc(local.mtime)}` : '-'}`.
 */
export function crashEntryFor(
  path: string,
  remote: { etag: string | null; size: number } | null,
  local: { size: number; mtime: number } | null,
  maxRequestSizeMB: number,
): CrashEntry | null {
  // exceedsRequestCeiling is false for every size when the ceiling is <= 0, so that case yields null here.
  const remoteOver = remote !== null && exceedsRequestCeiling(remote.size, maxRequestSizeMB);
  const localOver = local !== null && exceedsRequestCeiling(local.size, maxRequestSizeMB);
  if (!remoteOver && !localOver) return null;
  const direction: CrashDirection = local === null ? 'down' : remote === null ? 'up' : 'both';
  const remotePart = remote?.etag || '-';
  const localPart = local ? `${local.size}:${Math.trunc(local.mtime)}` : '-';
  return { path, direction, version: `r=${remotePart};l=${localPart}` };
}

export interface CrashGuardDeps {
  adapter: Pick<DataAdapter, 'read' | 'write' | 'exists' | 'remove'>;
  pluginDir: string;
  deviceId: string;
  /** Removes the staging temp file left by an interrupted transfer (LocalAdapter.removeTmp(tmpPathFor(path))). */
  removeStagingFor(path: string): Promise<void>;
  logger?: Pick<FileLogger, 'log'>;
}

const EMPTY_FILE_VERSION = 1;

function emptyFile(): CrashGuardFile {
  return { version: EMPTY_FILE_VERSION, inFlight: null, crashes: [] };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isDirection(value: unknown): value is CrashDirection {
  return value === 'down' || value === 'up' || value === 'both';
}

// Copies only the known fields, so extra keys in the file never reach the in-memory state.
function toEntry(value: unknown): CrashEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.path !== 'string' || typeof v.version !== 'string' || !isDirection(v.direction)) return null;
  return { path: v.path, direction: v.direction, version: v.version };
}

function toRecord(value: unknown): CrashRecord | null {
  const entry = toEntry(value);
  if (entry === null) return null;
  const count = (value as Record<string, unknown>).count;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1) return null;
  return { ...entry, count };
}

// Null when the content is not a usable version 1 state: malformed JSON, another version, or a shape mismatch.
function parseState(raw: string): CrashGuardFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const p = parsed as Record<string, unknown>;
  if (p.version !== EMPTY_FILE_VERSION || !Array.isArray(p.crashes)) return null;
  let inFlight: CrashEntry | null = null;
  if (p.inFlight !== null) {
    inFlight = toEntry(p.inFlight);
    if (inFlight === null) return null;
  }
  const crashes: CrashRecord[] = [];
  for (const item of p.crashes) {
    const record = toRecord(item);
    if (record === null) return null;
    crashes.push(record);
  }
  // Entries for paths outside the vault are discarded one by one, keeping the rest of the state (docs/spec.md §9.3b).
  return {
    version: EMPTY_FILE_VERSION,
    inFlight: inFlight !== null && isExternalPath(inFlight.path) ? null : inFlight,
    crashes: crashes.filter((record) => !isExternalPath(record.path)),
  };
}

export class CrashGuard {
  private inFlight: CrashEntry | null = null;
  private crashes: CrashRecord[] = [];
  // Path of the run in progress; a run on the same path from inside it passes through without a marker.
  private activePath: string | null = null;
  // Tail of the queue of guarded runs; each run waits for the one requested before it.
  private runTail: Promise<void> = Promise.resolve();
  // Tail of the queue of saves, so the file always ends in the state of the latest save.
  private writeTail: Promise<void> = Promise.resolve();

  constructor(private readonly deps: CrashGuardDeps) {}

  /** Startup: count a leftover inFlight as one crash, clean its temp file, persist. Never throws. */
  async load(): Promise<void> {
    const state = await this.readState();
    this.crashes = state.crashes;
    this.inFlight = null;
    const leftover = state.inFlight;
    if (leftover === null) return;

    this.crashes = this.countCrash(state.crashes, leftover);
    const count = this.crashes.find((r) => r.path === leftover.path)?.count ?? 1;
    await this.log(
      `crash-guard: previous run stopped while processing ${leftover.path} (${leftover.direction}, ${leftover.version}) → crash count ${count}`,
    );
    try {
      await this.deps.removeStagingFor(leftover.path);
    } catch (err) {
      await this.log(`crash-guard: could not remove the temporary file of ${leftover.path} — ${errorMessage(err)}`);
    }
    await this.persist();
  }

  /** True when the same path and version crashed CRASH_QUARANTINE_COUNT times or more. */
  isQuarantined(entry: CrashEntry): boolean {
    return this.crashes.some(
      (r) => r.path === entry.path && r.version === entry.version && r.count >= CRASH_QUARANTINE_COUNT,
    );
  }

  /** Serializes guarded work (one at a time), persisting inFlight around fn. */
  async run<T>(entry: CrashEntry, fn: () => Promise<T>): Promise<T> {
    if (this.activePath === entry.path) return fn();

    // Taken before any await, so runs start in the order they were requested.
    const previous = this.runTail;
    let release: () => void = () => undefined;
    this.runTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;

    try {
      this.crashes = this.crashes.filter((r) => r.path !== entry.path || r.version === entry.version);
      this.inFlight = entry;
      await this.persist();
      this.activePath = entry.path;
      const value = await fn();
      this.crashes = this.crashes.filter((r) => r.path !== entry.path);
      return value;
    } finally {
      this.activePath = null;
      this.inFlight = null;
      // persist() never rejects, so the error of fn (if any) is the one that propagates.
      await this.persist();
      release();
    }
  }

  /** null entry → fn(); quarantined → onQuarantined(entry) without running fn; otherwise run(entry, fn). */
  async guarded<T>(
    entry: CrashEntry | null,
    onQuarantined: (entry: CrashEntry) => T,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (entry === null) return fn();
    if (this.isQuarantined(entry)) {
      await this.log(`crash-guard: skipped ${entry.path} (stopped twice while processing this version)`);
      return onQuarantined(entry);
    }
    return this.run(entry, fn);
  }

  /** Reset vault index: empty state, persisted. Never throws (logs). */
  async reset(): Promise<void> {
    this.inFlight = null;
    this.crashes = [];
    await this.persist();
  }

  /** Reset vault index without an engine: writes the empty state file. */
  static async resetFile(adapter: Pick<DataAdapter, 'write'>, pluginDir: string, deviceId: string): Promise<void> {
    await adapter.write(crashGuardPath(pluginDir, deviceId), JSON.stringify(emptyFile()));
  }

  // The record list after one more stop on `entry`: +1 on the record of the same path and version, otherwise
  // the records of that path are replaced by a single record with a count of one.
  private countCrash(crashes: CrashRecord[], entry: CrashEntry): CrashRecord[] {
    const next: CrashRecord[] = [];
    let counted = false;
    for (const r of crashes) {
      if (r.path !== entry.path) {
        next.push(r);
      } else if (!counted && r.version === entry.version) {
        next.push({ path: entry.path, direction: entry.direction, version: entry.version, count: r.count + 1 });
        counted = true;
      }
    }
    if (!counted) next.push({ path: entry.path, direction: entry.direction, version: entry.version, count: 1 });
    return next;
  }

  // A missing, unreadable or malformed file starts empty.
  private async readState(): Promise<CrashGuardFile> {
    const { adapter } = this.deps;
    const path = crashGuardPath(this.deps.pluginDir, this.deps.deviceId);
    let state: CrashGuardFile | null = null;
    try {
      if (await adapter.exists(path)) state = parseState(await adapter.read(path));
    } catch {
      state = null;
    }
    if (state === null) {
      await this.log('crash-guard: state unreadable, starting empty');
      return emptyFile();
    }
    return state;
  }

  // Saves the current state. Never rejects: a failed save is logged and the sync goes on.
  private persist(): Promise<void> {
    const body = JSON.stringify({ version: EMPTY_FILE_VERSION, inFlight: this.inFlight, crashes: this.crashes });
    const path = crashGuardPath(this.deps.pluginDir, this.deps.deviceId);
    const save = this.writeTail.then(async () => {
      try {
        await this.deps.adapter.write(path, body);
      } catch (err) {
        await this.log(`crash-guard: persist failed — ${errorMessage(err)}`);
      }
    });
    this.writeTail = save;
    return save;
  }

  // Logging must never affect a sync: a logger that throws or rejects is swallowed.
  private async log(message: string): Promise<void> {
    try {
      await this.deps.logger?.log(message);
    } catch {
      /* Logging must never affect a sync. */
    }
  }
}

/** In-memory guard for callers without a vault adapter (tests, SyncEngine default). */
export function createMemoryCrashGuard(): CrashGuard {
  const store = new Map<string, string>();
  const adapter: CrashGuardDeps['adapter'] = {
    exists: async (path) => store.has(path),
    read: async (path) => {
      const content = store.get(path);
      if (content === undefined) throw new Error(`no such file: ${path}`);
      return content;
    },
    write: async (path, data) => { store.set(path, data); },
    remove: async (path) => { store.delete(path); },
  };
  return new CrashGuard({ adapter, pluginDir: '.memory', deviceId: 'memory', removeStagingFor: async () => undefined });
}
