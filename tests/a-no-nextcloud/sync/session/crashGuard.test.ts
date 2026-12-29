// Direct tests for CrashGuard (docs/spec.md §9.4c): the on-disk "processing" marker written around files over
// the request ceiling, the crash count taken at startup, and the quarantine that follows two stops on the same
// version. The vault adapter is a Map-backed fake; a process kill is modelled by a run whose fn never settles
// and a fresh CrashGuard started on the same Map.
import { existsSync } from 'fs';
import { join } from 'path';
import { describe, it, expect, doubles } from '../../../testkit';
import {
  CRASH_QUARANTINE_COUNT,
  CrashGuard,
  crashEntryFor,
  crashGuardPath,
  createMemoryCrashGuard,
  type CrashGuardFile,
} from '../../../../src/sync/session/CrashGuard';
import type { CrashEntry, CrashRecord } from '../../../../src/types';

const PLUGIN_DIR = '.obsidian/plugins/x';
const DEVICE_ID = 'dev1';
const STATE_PATH = '.obsidian/plugins/x/crash-guard-dev1.json';

// 0.001 MB = floor(0.001 x 1048576) = 1048 bytes.
const CEILING_MB = 0.001;
const AT_CEILING = 1048;
const OVER_CEILING = 2048;
const MTIME = 1700000000000;

const DOWN: CrashEntry = { path: 'big/video.mp4', direction: 'down', version: 'r=e1;l=-' };
const DOWN_V2: CrashEntry = { ...DOWN, version: 'r=e2;l=-' };
const UP: CrashEntry = { path: 'big/photo.raw', direction: 'up', version: 'r=-;l=2048:1700000000000' };
const BOTH: CrashEntry = { path: 'notes/big.pdf', direction: 'both', version: 'r=e3;l=4096:1700000000123' };

const EMPTY_STATE: CrashGuardFile = { version: 1, inFlight: null, crashes: [] };
const UNREADABLE_LOG = 'crash-guard: state unreadable, starting empty';

function record(entry: CrashEntry, count: number): CrashRecord {
  return { ...entry, count };
}

function stateFile(inFlight: CrashEntry | null, crashes: CrashRecord[]): CrashGuardFile {
  return { version: 1, inFlight, crashes };
}

function previousRunLog(entry: CrashEntry, count: number): string {
  return `crash-guard: previous run stopped while processing ${entry.path} (${entry.direction}, ${entry.version}) → crash count ${count}`;
}

function tick(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

interface Faults { read: Error | null; write: Error | null }

// `file` seeds the state file (a string is stored verbatim, e.g. malformed JSON); `sharedStore` lets several
// guards act as successive processes on the same vault.
function setup(file?: CrashGuardFile | string, sharedStore?: Map<string, string>) {
  const store = sharedStore ?? new Map<string, string>();
  if (file !== undefined) store.set(STATE_PATH, typeof file === 'string' ? file : JSON.stringify(file));
  const faults: Faults = { read: null, write: null };
  const adapter = {
    exists: doubles.fn(async (p: string) => store.has(p)),
    read: doubles.fn(async (p: string) => {
      if (faults.read) throw faults.read;
      const content = store.get(p);
      if (content === undefined) throw new Error(`ENOENT: ${p}`);
      return content;
    }),
    write: doubles.fn(async (p: string, data: string) => {
      if (faults.write) throw faults.write;
      store.set(p, data);
    }),
    remove: doubles.fn(async (p: string) => { store.delete(p); }),
  };
  const logs: string[] = [];
  const logger = { log: doubles.fn(async (message: string) => { logs.push(message); }) };
  const removeStagingFor = doubles.fn(async (_path: string): Promise<void> => undefined);
  const guard = new CrashGuard({ adapter, pluginDir: PLUGIN_DIR, deviceId: DEVICE_ID, removeStagingFor, logger });
  return { guard, store, adapter, faults, logs, removeStagingFor };
}

function readState(store: Map<string, string>): CrashGuardFile {
  const raw = store.get(STATE_PATH);
  if (raw === undefined) throw new Error('the state file was not written');
  return JSON.parse(raw) as CrashGuardFile;
}

function crashesByPath(file: CrashGuardFile): Record<string, CrashRecord> {
  return Object.fromEntries(file.crashes.map((r: CrashRecord) => [r.path, r]));
}

// Starts a guarded run that never ends, like a process killed mid-transfer: resolves once the marker is on
// disk and fn has begun. The abandoned guard is simply dropped.
async function startAndNeverFinish(guard: CrashGuard, entry: CrashEntry): Promise<void> {
  await new Promise<void>((resolve) => {
    void guard.run(entry, () => {
      resolve();
      return new Promise<never>(() => undefined);
    });
  });
}

describe('[SPEC:CGD-2] crashGuardPath', () => {
  it('[SPEC:CGD-2] puts the state file in the plugin folder, named after the device', () => {
    expect(crashGuardPath('.obsidian/plugins/x', 'dev1')).toBe('.obsidian/plugins/x/crash-guard-dev1.json');
  });

  it('[SPEC:CGD-2] gives each device its own file', () => {
    expect(crashGuardPath(PLUGIN_DIR, 'dev1')).not.toBe(crashGuardPath(PLUGIN_DIR, 'dev2'));
  });
});

describe('[SPEC:CGD-2] crashEntryFor', () => {
  it('[SPEC:CGD-2] builds a "down" entry when the local file is absent', () => {
    expect(crashEntryFor('big/video.mp4', { etag: 'e1', size: OVER_CEILING }, null, CEILING_MB)).toEqual({
      path: 'big/video.mp4',
      direction: 'down',
      version: 'r=e1;l=-',
    });
  });

  it('[SPEC:CGD-2] builds an "up" entry when the remote file is absent', () => {
    expect(crashEntryFor('big/photo.raw', null, { size: OVER_CEILING, mtime: MTIME }, CEILING_MB)).toEqual({
      path: 'big/photo.raw',
      direction: 'up',
      version: 'r=-;l=2048:1700000000000',
    });
  });

  it('[SPEC:CGD-2] builds a "both" entry joining the remote ETag and the local size and mtime', () => {
    expect(
      crashEntryFor('notes/big.pdf', { etag: 'e3', size: OVER_CEILING }, { size: OVER_CEILING, mtime: MTIME }, CEILING_MB),
    ).toEqual({ path: 'notes/big.pdf', direction: 'both', version: 'r=e3;l=2048:1700000000000' });
  });

  it('[SPEC:CGD-2] truncates a fractional mtime to whole milliseconds', () => {
    const entry = crashEntryFor('a.bin', null, { size: OVER_CEILING, mtime: MTIME + 0.9 }, CEILING_MB);
    expect(entry?.version).toBe('r=-;l=2048:1700000000000');
  });

  it.each([
    ['a null ETag', null],
    ['an empty ETag', ''],
  ])('[SPEC:CGD-2] writes "-" for the remote part when the remote has %s', (_label, etag) => {
    expect(crashEntryFor('a.bin', { etag, size: OVER_CEILING }, null, CEILING_MB)).toEqual({
      path: 'a.bin',
      direction: 'down',
      version: 'r=-;l=-',
    });
  });

  it('[SPEC:CGD-2] copies the ETag into the version as given, adding and stripping nothing', () => {
    expect(crashEntryFor('a.bin', { etag: '"e1"', size: OVER_CEILING }, null, CEILING_MB)?.version).toBe('r="e1";l=-');
    expect(crashEntryFor('a.bin', { etag: 'e1', size: OVER_CEILING }, null, CEILING_MB)?.version).toBe('r=e1;l=-');
  });

  it('[SPEC:CGD-2] builds an entry when only the remote side is over the ceiling', () => {
    expect(
      crashEntryFor('a.bin', { etag: 'e1', size: OVER_CEILING }, { size: AT_CEILING, mtime: MTIME }, CEILING_MB),
    ).toEqual({ path: 'a.bin', direction: 'both', version: 'r=e1;l=1048:1700000000000' });
  });

  it('[SPEC:CGD-2] builds an entry when only the local side is over the ceiling', () => {
    expect(
      crashEntryFor('a.bin', { etag: 'e1', size: AT_CEILING }, { size: OVER_CEILING, mtime: MTIME }, CEILING_MB),
    ).toEqual({ path: 'a.bin', direction: 'both', version: 'r=e1;l=2048:1700000000000' });
  });

  it('[SPEC:CGD-2] treats one byte more than the ceiling as over it', () => {
    expect(crashEntryFor('a.bin', { etag: 'e1', size: AT_CEILING + 1 }, null, CEILING_MB)).not.toBeNull();
  });

  it.each([0, -1, -0.5])('[SPEC:CGD-2] returns null when the ceiling is %p, whatever the sizes', (ceiling) => {
    const huge = 10 * 1024 * 1024 * 1024;
    expect(crashEntryFor('a.bin', { etag: 'e1', size: huge }, { size: huge, mtime: MTIME }, ceiling)).toBeNull();
    expect(crashEntryFor('a.bin', { etag: 'e1', size: huge }, null, ceiling)).toBeNull();
    expect(crashEntryFor('a.bin', null, { size: huge, mtime: MTIME }, ceiling)).toBeNull();
  });

  it('[SPEC:CGD-2] returns null when both sides are at or under the ceiling', () => {
    expect(
      crashEntryFor('a.bin', { etag: 'e1', size: AT_CEILING }, { size: AT_CEILING, mtime: MTIME }, CEILING_MB),
    ).toBeNull();
    expect(crashEntryFor('a.bin', { etag: 'e1', size: 10 }, { size: 10, mtime: MTIME }, CEILING_MB)).toBeNull();
  });

  it('[SPEC:CGD-2] returns null when the only known side is at or under the ceiling', () => {
    expect(crashEntryFor('a.bin', { etag: 'e1', size: AT_CEILING }, null, CEILING_MB)).toBeNull();
    expect(crashEntryFor('a.bin', null, { size: AT_CEILING, mtime: MTIME }, CEILING_MB)).toBeNull();
  });

  it('[SPEC:CGD-2] returns null when neither side is known', () => {
    expect(crashEntryFor('a.bin', null, null, CEILING_MB)).toBeNull();
  });
});

describe('CrashGuard.load', () => {
  describe('[SPEC:CGD-4] a marker left by the previous run', () => {
    it('[SPEC:CGD-4] starts a count of one when the path has no record', async () => {
      const { guard, store, logs } = setup(stateFile(DOWN, []));

      await guard.load();

      expect(readState(store)).toEqual(stateFile(null, [record(DOWN, 1)]));
      expect(logs).toContain(
        'crash-guard: previous run stopped while processing big/video.mp4 (down, r=e1;l=-) → crash count 1',
      );
      expect(guard.isQuarantined(DOWN)).toBe(false);
    });

    it('[SPEC:CGD-4][SPEC:CGD-5] adds one crash to the record of the same path and version', async () => {
      const { guard, store, logs } = setup(stateFile(DOWN, [record(DOWN, 1)]));

      await guard.load();

      expect(readState(store)).toEqual(stateFile(null, [record(DOWN, 2)]));
      expect(logs).toContain(previousRunLog(DOWN, 2));
      expect(guard.isQuarantined(DOWN)).toBe(true);
    });

    it('[SPEC:CGD-4] replaces the record of a different version of the same path with a count of one', async () => {
      const { guard, store, logs } = setup(stateFile(DOWN_V2, [record(DOWN, 2)]));

      await guard.load();

      expect(readState(store)).toEqual(stateFile(null, [record(DOWN_V2, 1)]));
      expect(logs).toContain(previousRunLog(DOWN_V2, 1));
      expect(guard.isQuarantined(DOWN)).toBe(false);
      expect(guard.isQuarantined(DOWN_V2)).toBe(false);
    });

    it('[SPEC:CGD-4] leaves the records of other paths alone', async () => {
      const { guard, store } = setup(stateFile(DOWN, [record(UP, 1), record(BOTH, 2), record(DOWN, 1)]));

      await guard.load();

      const persisted = readState(store);
      expect(persisted.crashes).toHaveLength(3);
      expect(crashesByPath(persisted)).toEqual({
        [UP.path]: record(UP, 1),
        [BOTH.path]: record(BOTH, 2),
        [DOWN.path]: record(DOWN, 2),
      });
    });

    it.each([
      ['down', DOWN],
      ['up', UP],
      ['both', BOTH],
    ])('[SPEC:CGD-4] logs the direction and the version of the interrupted %s transfer', async (_label, entry) => {
      const { guard, logs } = setup(stateFile(entry, []));

      await guard.load();

      expect(logs).toContain(previousRunLog(entry, 1));
    });

    it('[SPEC:CGD-4] removes the temporary file of the interrupted path', async () => {
      const { guard, removeStagingFor } = setup(stateFile(UP, []));

      await guard.load();

      expect(removeStagingFor).toHaveBeenCalledTimes(1);
      expect(removeStagingFor).toHaveBeenCalledWith(UP.path);
    });

    it('[SPEC:CGD-4] writes the state back with inFlight set to null', async () => {
      const { guard, store } = setup(stateFile(DOWN, []));

      await guard.load();

      expect(readState(store).inFlight).toBeNull();
    });

    it('[SPEC:CGD-4] still counts the crash and clears the marker when removing the temporary file fails', async () => {
      const { guard, store, logs, removeStagingFor } = setup(stateFile(DOWN, [record(DOWN, 1)]));
      removeStagingFor.mockRejectedValueOnce(new Error('disk busy'));

      await expect(guard.load()).resolves.toBeUndefined();

      expect(readState(store)).toEqual(stateFile(null, [record(DOWN, 2)]));
      expect(logs).toContain(previousRunLog(DOWN, 2));
      // The failure itself is logged too (wording is not fixed).
      expect(logs.length).toBeGreaterThanOrEqual(2);
    });

    it('[SPEC:CGD-4] works without a logger', async () => {
      const store = new Map<string, string>([[STATE_PATH, JSON.stringify(stateFile(DOWN, []))]]);
      const adapter = {
        exists: async (p: string) => store.has(p),
        read: async (p: string) => store.get(p) ?? '',
        write: async (p: string, data: string) => { store.set(p, data); },
        remove: async (p: string) => { store.delete(p); },
      };
      const guard = new CrashGuard({
        adapter,
        pluginDir: PLUGIN_DIR,
        deviceId: DEVICE_ID,
        removeStagingFor: async () => undefined,
      });

      await expect(guard.load()).resolves.toBeUndefined();

      expect(readState(store)).toEqual(stateFile(null, [record(DOWN, 1)]));
    });
  });

  describe('[SPEC:CGD-4][SPEC:CGD-5] a state without a leftover marker', () => {
    it('[SPEC:CGD-4] changes no count and removes no temporary file', async () => {
      const { guard, logs, removeStagingFor } = setup(stateFile(null, [record(DOWN, 1)]));

      await guard.load();

      expect(removeStagingFor).not.toHaveBeenCalled();
      expect(logs.filter((l) => l.startsWith('crash-guard: previous run stopped'))).toEqual([]);
      expect(guard.isQuarantined(DOWN)).toBe(false);
    });

    it('[SPEC:CGD-5] keeps the records of earlier runs, so a count of two is still quarantined', async () => {
      const { guard } = setup(stateFile(null, [record(DOWN, 2)]));

      await guard.load();

      expect(guard.isQuarantined(DOWN)).toBe(true);
    });
  });

  describe('[SPEC:CGD-9] an unusable state file', () => {
    // inFlight and a count of 2 are present where the file parses, to show the whole file is discarded.
    const UNREADABLE: Array<[string, string | undefined]> = [
      ['a missing file', undefined],
      ['malformed JSON', '{"version":1,"inFlight":'],
      ['another format version', JSON.stringify({ version: 2, inFlight: DOWN, crashes: [record(DOWN, 2)] })],
      ['crashes that is not an array', JSON.stringify({ version: 1, inFlight: DOWN, crashes: {} })],
      ['a JSON null', 'null'],
      ['a JSON array', '[]'],
    ];

    it.each(UNREADABLE)('[SPEC:CGD-9] starts empty and logs once for %s', async (_label, content) => {
      const { guard, logs, removeStagingFor } = setup(content);

      await expect(guard.load()).resolves.toBeUndefined();

      expect(logs.filter((l) => l === UNREADABLE_LOG)).toHaveLength(1);
      expect(guard.isQuarantined(DOWN)).toBe(false);
      expect(removeStagingFor).not.toHaveBeenCalled();
    });

    it('[SPEC:CGD-9] starts empty and logs when the file cannot be read', async () => {
      const { guard, logs, faults, removeStagingFor } = setup(stateFile(DOWN, [record(DOWN, 2)]));
      faults.read = new Error('EACCES');

      await expect(guard.load()).resolves.toBeUndefined();

      expect(logs).toContain(UNREADABLE_LOG);
      expect(guard.isQuarantined(DOWN)).toBe(false);
      expect(removeStagingFor).not.toHaveBeenCalled();
    });

    it('[SPEC:CGD-9] a later run replaces the unusable file with a valid one', async () => {
      const { guard, store } = setup('{"version":1,"inFlight":');
      await guard.load();

      await guard.run(DOWN, async () => undefined);

      expect(readState(store)).toEqual(EMPTY_STATE);
    });
  });
});

describe('[SPEC:CGD-5] CrashGuard.isQuarantined', () => {
  it('[SPEC:CGD-5] quarantines after two crashes of the same path and version', () => {
    expect(CRASH_QUARANTINE_COUNT).toBe(2);
  });

  it('[SPEC:CGD-5] is true at a count of two or more and false at one', async () => {
    const third: CrashEntry = { path: 'c.bin', direction: 'down', version: 'r=e9;l=-' };
    const { guard } = setup(stateFile(null, [record(DOWN, 1), record(UP, 2), record(third, 3)]));
    await guard.load();

    expect(guard.isQuarantined(DOWN)).toBe(false);
    expect(guard.isQuarantined(UP)).toBe(true);
    expect(guard.isQuarantined(third)).toBe(true);
  });

  it('[SPEC:CGD-5] compares the path and the version, not the direction', async () => {
    const { guard } = setup(stateFile(null, [record(UP, 2)]));
    await guard.load();

    expect(guard.isQuarantined({ ...UP, direction: 'both' })).toBe(true);
    expect(guard.isQuarantined({ ...UP, direction: 'down' })).toBe(true);
  });

  it('[SPEC:CGD-5] is false for another version of the quarantined path and for another path', async () => {
    const { guard } = setup(stateFile(null, [record(UP, 2)]));
    await guard.load();

    expect(guard.isQuarantined({ ...UP, version: 'r=-;l=4096:1700000000001' })).toBe(false);
    expect(guard.isQuarantined({ ...UP, path: 'big/other.raw' })).toBe(false);
  });

  it('[SPEC:CGD-5] is false for everything before anything has been recorded', () => {
    const { guard } = setup();

    expect(guard.isQuarantined(DOWN)).toBe(false);
    expect(guard.isQuarantined(UP)).toBe(false);
  });
});

describe('[SPEC:CGD-5] CrashGuard.guarded', () => {
  it('[SPEC:CGD-5] runs fn without a marker when the entry is null', async () => {
    const { guard, adapter } = setup();
    const onQuarantined = doubles.fn((_e: CrashEntry) => 'kept');
    const fn = doubles.fn(async () => 'ran');

    await expect(guard.guarded(null, onQuarantined, fn)).resolves.toBe('ran');

    expect(fn).toHaveBeenCalledTimes(1);
    expect(onQuarantined).not.toHaveBeenCalled();
    expect(adapter.write).not.toHaveBeenCalled();
  });

  it('[SPEC:CGD-5] returns onQuarantined(entry) without running fn when the version stopped twice', async () => {
    const { guard, adapter, logs } = setup(stateFile(null, [record(DOWN, 2)]));
    await guard.load();
    const writesAfterLoad = adapter.write.mock.calls.length;
    const onQuarantined = doubles.fn((_e: CrashEntry) => 'kept');
    const fn = doubles.fn(async () => 'ran');

    await expect(guard.guarded(DOWN, onQuarantined, fn)).resolves.toBe('kept');

    expect(fn).not.toHaveBeenCalled();
    expect(onQuarantined).toHaveBeenCalledTimes(1);
    expect(onQuarantined).toHaveBeenCalledWith(DOWN);
    expect(adapter.write.mock.calls.length).toBe(writesAfterLoad);
    expect(logs).toContain('crash-guard: skipped big/video.mp4 (stopped twice while processing this version)');
  });

  it('[SPEC:CGD-5] runs fn under a marker after a single crash', async () => {
    const { guard, store } = setup(stateFile(null, [record(DOWN, 1)]));
    await guard.load();
    const seen: CrashGuardFile[] = [];
    const onQuarantined = doubles.fn((_e: CrashEntry) => 'kept');

    const result = await guard.guarded(DOWN, onQuarantined, async () => {
      seen.push(readState(store));
      return 'ran';
    });

    expect(result).toBe('ran');
    expect(onQuarantined).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    expect(seen[0].inFlight).toEqual(DOWN);
    expect(readState(store)).toEqual(EMPTY_STATE);
  });

  it('[SPEC:CGD-5] does not skip a new version of a quarantined path, and the old record goes away', async () => {
    const { guard, store } = setup(stateFile(null, [record(DOWN, 2)]));
    await guard.load();
    const onQuarantined = doubles.fn((_e: CrashEntry) => 'kept');

    const result = await guard.guarded(DOWN_V2, onQuarantined, async () => 'ran');

    expect(result).toBe('ran');
    expect(onQuarantined).not.toHaveBeenCalled();
    expect(readState(store)).toEqual(EMPTY_STATE);
    expect(guard.isQuarantined(DOWN)).toBe(false);
  });

  it('[SPEC:CGD-5] passes the error of fn through', async () => {
    const { guard } = setup();

    await expect(guard.guarded(DOWN, () => 'kept', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
  });
});

describe('CrashGuard.run', () => {
  it('persists inFlight before fn runs and writes null afterwards, returning the value of fn', async () => {
    const { guard, store, adapter } = setup();
    const seen: Array<{ state: CrashGuardFile; writes: number }> = [];

    const result = await guard.run(DOWN, async () => {
      seen.push({ state: readState(store), writes: adapter.write.mock.calls.length });
      return 'done';
    });

    expect(result).toBe('done');
    expect(seen).toHaveLength(1);
    expect(seen[0].writes).toBeGreaterThanOrEqual(1);
    expect(seen[0].state).toEqual(stateFile(DOWN, []));
    expect(readState(store)).toEqual(EMPTY_STATE);
  });

  it('writes inFlight null and rethrows the error of fn when fn fails', async () => {
    const { guard, store } = setup();
    const failure = new Error('boom');

    await expect(guard.run(DOWN, async () => { throw failure; })).rejects.toBe(failure);

    expect(readState(store).inFlight).toBeNull();
  });

  it('[SPEC:CGD-7] clears the record of its path when fn ends without an exception', async () => {
    const { guard, store } = setup(stateFile(null, [record(DOWN, 1), record(UP, 1)]));
    await guard.load();

    await guard.run(DOWN, async () => undefined);

    expect(readState(store)).toEqual(stateFile(null, [record(UP, 1)]));
    expect(guard.isQuarantined(DOWN)).toBe(false);
  });

  it('[SPEC:CGD-7] keeps the record of its path, with the same count, when fn throws', async () => {
    const { guard, store } = setup(stateFile(null, [record(DOWN, 1), record(UP, 1)]));
    await guard.load();

    await expect(guard.run(DOWN, async () => { throw new Error('boom'); })).rejects.toThrow('boom');

    const persisted = readState(store);
    expect(persisted.inFlight).toBeNull();
    expect(persisted.crashes).toHaveLength(2);
    expect(crashesByPath(persisted)).toEqual({ [DOWN.path]: record(DOWN, 1), [UP.path]: record(UP, 1) });
  });

  it('[SPEC:CGD-7] does not add a record when fn throws and the path had none', async () => {
    const { guard, store } = setup();

    await expect(guard.run(DOWN, async () => { throw new Error('boom'); })).rejects.toThrow('boom');

    expect(readState(store)).toEqual(EMPTY_STATE);
    expect(guard.isQuarantined(DOWN)).toBe(false);
  });

  it('[SPEC:CGD-7] keeps a record of the same version while fn runs, so a stop in fn is counted again', async () => {
    const { guard, store } = setup(stateFile(null, [record(DOWN, 1)]));
    await guard.load();
    const seen: CrashGuardFile[] = [];

    await guard.run(DOWN, async () => { seen.push(readState(store)); });

    expect(seen).toEqual([stateFile(DOWN, [record(DOWN, 1)])]);
  });

  it('[SPEC:CGD-7] replaces a record of another version of the path as soon as the new version starts', async () => {
    const { guard, store } = setup(stateFile(null, [record(DOWN, 2), record(UP, 1)]));
    await guard.load();
    const seen: CrashGuardFile[] = [];

    await expect(
      guard.run(DOWN_V2, async () => {
        seen.push(readState(store));
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(seen).toEqual([stateFile(DOWN_V2, [record(UP, 1)])]);
    expect(readState(store)).toEqual(stateFile(null, [record(UP, 1)]));
    expect(guard.isQuarantined(DOWN)).toBe(false);
    expect(guard.isQuarantined(DOWN_V2)).toBe(false);
  });
});

describe('[SPEC:CGD-3] CrashGuard.run serializes guarded work', () => {
  it('[SPEC:CGD-3] does not start a second run until the first has ended', async () => {
    const { guard, store } = setup();
    const order: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const first = guard.run(DOWN, async () => {
      order.push('first:start');
      await gate;
      order.push('first:end');
    });
    const second = guard.run(UP, async () => {
      order.push('second:start');
      order.push('second:end');
    });
    await tick();

    expect(order).toEqual(['first:start']);
    expect(readState(store).inFlight).toEqual(DOWN);

    releaseFirst();
    await Promise.all([first, second]);

    expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
    expect(readState(store)).toEqual(EMPTY_STATE);
  });

  it('[SPEC:CGD-3] never overlaps queued runs and starts them in the order requested', async () => {
    const { guard } = setup();
    const entries = ['a', 'b', 'c', 'd'].map((n): CrashEntry => ({ path: `${n}.bin`, direction: 'down', version: 'r=e1;l=-' }));
    const started: string[] = [];
    let active = 0;
    let maxActive = 0;

    await Promise.all(
      entries.map((e) =>
        guard.run(e, async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          started.push(e.path);
          await tick();
          active -= 1;
        }),
      ),
    );

    expect(maxActive).toBe(1);
    expect(started).toEqual(['a.bin', 'b.bin', 'c.bin', 'd.bin']);
  });

  it('[SPEC:CGD-3] lets the next run start after a failed one', async () => {
    const { guard } = setup();

    const first = guard.run(DOWN, async () => { throw new Error('first failed'); });
    const second = guard.run(UP, async () => 'second ran');

    await expect(first).rejects.toThrow('first failed');
    await expect(second).resolves.toBe('second ran');
  });

  it.each([
    ['the same entry', DOWN],
    ['another version of the same path', DOWN_V2],
  ])('[SPEC:CGD-3] a nested run on %s passes through without writing a marker', async (_label, inner) => {
    const { guard, store, adapter } = setup();
    const seen: Array<{ state: CrashGuardFile; writes: number }> = [];

    const result = await guard.run(DOWN, async () => {
      const writesBefore = adapter.write.mock.calls.length;
      const value = await guard.run(inner, async () => {
        seen.push({ state: readState(store), writes: adapter.write.mock.calls.length - writesBefore });
        return 'inner';
      });
      seen.push({ state: readState(store), writes: adapter.write.mock.calls.length - writesBefore });
      return value;
    });

    expect(result).toBe('inner');
    expect(seen).toEqual([
      { state: stateFile(DOWN, []), writes: 0 },
      { state: stateFile(DOWN, []), writes: 0 },
    ]);
    expect(readState(store)).toEqual(EMPTY_STATE);
  });

  it('[SPEC:CGD-3] a nested run that fails reaches the caller inside fn', async () => {
    const { guard } = setup();

    const outcome = await guard.run(DOWN, async () => {
      try {
        await guard.run(DOWN, async () => { throw new Error('inner failed'); });
        return 'no error';
      } catch (err) {
        return (err as Error).message;
      }
    });

    expect(outcome).toBe('inner failed');
  });

  it('[SPEC:CGD-3] writes a marker again for the same path once the earlier run has ended, even after a failure', async () => {
    const { guard, store } = setup();
    await expect(guard.run(DOWN, async () => { throw new Error('first'); })).rejects.toThrow('first');
    const seen: CrashGuardFile[] = [];

    await guard.run(DOWN, async () => { seen.push(readState(store)); });

    expect(seen).toEqual([stateFile(DOWN, [])]);
  });
});

describe('[SPEC:CGD-8] reset', () => {
  it('[SPEC:CGD-8] empties the records in memory and persists the empty state', async () => {
    const { guard, store } = setup(stateFile(null, [record(DOWN, 2), record(UP, 1)]));
    await guard.load();
    expect(guard.isQuarantined(DOWN)).toBe(true);

    await guard.reset();

    expect(guard.isQuarantined(DOWN)).toBe(false);
    expect(readState(store)).toEqual(EMPTY_STATE);
  });

  it('[SPEC:CGD-8] leaves nothing for a guard started afterwards', async () => {
    const first = setup(stateFile(null, [record(DOWN, 2)]));
    await first.guard.load();
    await first.guard.reset();

    const next = setup(undefined, first.store);
    await next.guard.load();

    expect(next.guard.isQuarantined(DOWN)).toBe(false);
    expect(next.logs).not.toContain(UNREADABLE_LOG);
  });

  it('[SPEC:CGD-8] static resetFile writes the empty state without any engine or guard instance', async () => {
    const writes: Array<[string, string]> = [];

    await CrashGuard.resetFile(
      { write: async (p: string, data: string) => { writes.push([p, data]); } },
      PLUGIN_DIR,
      DEVICE_ID,
    );

    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toBe(STATE_PATH);
    expect(JSON.parse(writes[0][1])).toEqual(EMPTY_STATE);
  });

  it('[SPEC:CGD-8] static resetFile replaces a non-empty file, and the next guard starts clean', async () => {
    const { store, adapter } = setup(stateFile(DOWN, [record(DOWN, 2)]));

    await CrashGuard.resetFile(adapter, PLUGIN_DIR, DEVICE_ID);

    expect(readState(store)).toEqual(EMPTY_STATE);
    const next = setup(undefined, store);
    await next.guard.load();
    expect(next.guard.isQuarantined(DOWN)).toBe(false);
    expect(next.removeStagingFor).not.toHaveBeenCalled();
    expect(next.logs).not.toContain(UNREADABLE_LOG);
  });

  it('[SPEC:CGD-8] static resetFile creates the file when none exists yet', async () => {
    const { store, adapter } = setup();

    await CrashGuard.resetFile(adapter, PLUGIN_DIR, DEVICE_ID);

    expect(readState(store)).toEqual(EMPTY_STATE);
  });
});

describe('[SPEC:CGD-9] a failing save never reaches the caller', () => {
  it('[SPEC:CGD-9] run still runs fn, returns its value and logs when the marker cannot be written', async () => {
    const { guard, faults, logs } = setup();
    faults.write = new Error('disk full');
    const fn = doubles.fn(async () => 'done');

    await expect(guard.run(DOWN, fn)).resolves.toBe('done');

    expect(fn).toHaveBeenCalledTimes(1);
    expect(logs).toContain('crash-guard: persist failed — disk full');
  });

  it('[SPEC:CGD-9] run rethrows the error of fn, not the persistence error', async () => {
    const { guard, faults } = setup();
    faults.write = new Error('disk full');

    await expect(guard.run(DOWN, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
  });

  it('[SPEC:CGD-9] run only logs a failure of the closing write', async () => {
    const { guard, faults, logs } = setup();

    const result = await guard.run(DOWN, async () => {
      faults.write = new Error('late failure');
      return 'done';
    });

    expect(result).toBe('done');
    expect(logs).toContain('crash-guard: persist failed — late failure');
  });

  it('[SPEC:CGD-9] a failed save does not leave the mutex held', async () => {
    const { guard, faults } = setup();
    faults.write = new Error('disk full');
    await guard.run(DOWN, async () => undefined);

    await expect(guard.run(UP, async () => 'next')).resolves.toBe('next');
  });

  it('[SPEC:CGD-9] load resolves and logs when the leftover marker cannot be saved', async () => {
    const { guard, faults, logs } = setup(stateFile(DOWN, []));
    faults.write = new Error('read-only vault');

    await expect(guard.load()).resolves.toBeUndefined();

    expect(logs).toContain(previousRunLog(DOWN, 1));
    expect(logs).toContain('crash-guard: persist failed — read-only vault');
  });

  it('[SPEC:CGD-9] reset resolves and logs when the empty state cannot be saved', async () => {
    const { guard, faults, logs } = setup();
    faults.write = new Error('read-only vault');

    await expect(guard.reset()).resolves.toBeUndefined();

    expect(logs).toContain('crash-guard: persist failed — read-only vault');
  });
});

describe('stops and restarts across processes', () => {
  it('[SPEC:CGD-4][SPEC:CGD-5] two stops on the same version quarantine it; one stop does not', async () => {
    const store = new Map<string, string>();

    const first = setup(undefined, store);
    await first.guard.load();
    await startAndNeverFinish(first.guard, DOWN);
    expect(readState(store).inFlight).toEqual(DOWN);

    const second = setup(undefined, store);
    await second.guard.load();
    expect(second.logs).toContain(previousRunLog(DOWN, 1));
    expect(second.guard.isQuarantined(DOWN)).toBe(false);
    await startAndNeverFinish(second.guard, DOWN);

    const third = setup(undefined, store);
    await third.guard.load();
    expect(third.logs).toContain(previousRunLog(DOWN, 2));
    expect(third.guard.isQuarantined(DOWN)).toBe(true);
    expect(third.guard.isQuarantined(DOWN_V2)).toBe(false);
    expect(third.removeStagingFor).toHaveBeenCalledWith(DOWN.path);

    const fourth = setup(undefined, store);
    await fourth.guard.load();
    expect(fourth.guard.isQuarantined(DOWN)).toBe(true);
  });

  it('[SPEC:CGD-7] a run that ends cleanly between two stops starts the count over', async () => {
    const store = new Map<string, string>();

    const first = setup(undefined, store);
    await first.guard.load();
    await startAndNeverFinish(first.guard, DOWN);

    const second = setup(undefined, store);
    await second.guard.load();
    await second.guard.run(DOWN, async () => undefined);
    expect(readState(store)).toEqual(EMPTY_STATE);
    await startAndNeverFinish(second.guard, DOWN);

    const third = setup(undefined, store);
    await third.guard.load();
    expect(third.logs).toContain(previousRunLog(DOWN, 1));
    expect(third.guard.isQuarantined(DOWN)).toBe(false);
  });

  it('[SPEC:CGD-7] a failed run between two stops keeps the count, so the next stop quarantines', async () => {
    const store = new Map<string, string>();

    const first = setup(undefined, store);
    await first.guard.load();
    await startAndNeverFinish(first.guard, DOWN);

    const second = setup(undefined, store);
    await second.guard.load();
    await expect(second.guard.run(DOWN, async () => { throw new Error('network down'); })).rejects.toThrow('network down');
    await startAndNeverFinish(second.guard, DOWN);

    const third = setup(undefined, store);
    await third.guard.load();
    expect(third.logs).toContain(previousRunLog(DOWN, 2));
    expect(third.guard.isQuarantined(DOWN)).toBe(true);
  });

  it('[SPEC:CGD-7] a stop on a changed version starts a new count and drops the old version', async () => {
    const store = new Map<string, string>();

    const first = setup(undefined, store);
    await first.guard.load();
    await startAndNeverFinish(first.guard, DOWN);
    const second = setup(undefined, store);
    await second.guard.load();
    await startAndNeverFinish(second.guard, DOWN);
    const third = setup(undefined, store);
    await third.guard.load();
    expect(third.guard.isQuarantined(DOWN)).toBe(true);

    await startAndNeverFinish(third.guard, DOWN_V2);

    const fourth = setup(undefined, store);
    await fourth.guard.load();
    expect(fourth.logs).toContain(previousRunLog(DOWN_V2, 1));
    expect(fourth.guard.isQuarantined(DOWN)).toBe(false);
    expect(fourth.guard.isQuarantined(DOWN_V2)).toBe(false);
    expect(readState(store).crashes).toEqual([record(DOWN_V2, 1)]);
  });
});

describe('createMemoryCrashGuard', () => {
  it('returns a CrashGuard that starts empty', () => {
    const guard = createMemoryCrashGuard();

    expect(guard).toBeInstanceOf(CrashGuard);
    expect(guard.isQuarantined(DOWN)).toBe(false);
  });

  it('runs guarded work and returns its value or rethrows its error', async () => {
    const guard = createMemoryCrashGuard();

    await expect(guard.run(DOWN, async () => 'done')).resolves.toBe('done');
    await expect(guard.run(DOWN, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    await expect(guard.guarded(null, () => 'kept', async () => 'ran')).resolves.toBe('ran');
    await expect(guard.guarded(UP, () => 'kept', async () => 'ran')).resolves.toBe('ran');
  });

  it('[SPEC:CGD-3] serializes guarded work like the file-backed guard', async () => {
    const guard = createMemoryCrashGuard();
    let active = 0;
    let maxActive = 0;
    const work = async (): Promise<void> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await tick();
      active -= 1;
    };

    await Promise.all([guard.run(DOWN, work), guard.run(UP, work), guard.run(BOTH, work)]);

    expect(maxActive).toBe(1);
  });

  it('resolves load() and reset() without a vault', async () => {
    const guard = createMemoryCrashGuard();

    await expect(guard.load()).resolves.toBeUndefined();
    await expect(guard.reset()).resolves.toBeUndefined();
  });

  it('does not write any file to disk', async () => {
    const guard = createMemoryCrashGuard();

    await guard.run(DOWN, async () => undefined);
    await guard.reset();

    expect(existsSync(join(process.cwd(), '.memory'))).toBe(false);
  });
});
