// Direct tests for the local presence helpers (docs/spec.md §8a.1). The vault index
// (Vault.getAllFolders / getAbstractFileByPath) never lists dot-prefixed paths, so "is this path on
// disk?" must be answered by adapter.stat, and "which folders exist locally?" must be the index plus
// the folders the disk walk found outside it. stat answers null only for ENOENT: every other failure
// is treated as present, so an unanswerable check can never lead to a deletion.
import { normalizePath, Vault } from 'obsidian';
import { describe, it, expect, doubles } from '../../../testkit';
import {
  probeLocalPresence,
  probeLocalPresenceAll,
  localFolderSet,
} from '../../../../src/sync/scan/localPresence';
import { LOCAL_PROBE_CONCURRENCY } from '../../../../src/util/limits';

type Stat = { type: 'file' | 'folder'; size: number; mtime: number; ctime: number } | null;

const FOLDER_STAT: Stat = { type: 'folder', size: 0, mtime: 0, ctime: 0 };
const FILE_STAT: Stat = { type: 'file', size: 3, mtime: 1, ctime: 1 };

function makeAdapter(stat: (p: string) => Promise<Stat>) {
  const statMock = doubles.fn(stat);
  return { adapter: { stat: statMock }, statMock };
}

function makeLogger() {
  const log = doubles.fn();
  return { logger: { log }, log };
}

describe('probeLocalPresence', () => {
  it("returns 'absent' when stat reports null, and does not log", async () => {
    const { adapter, statMock } = makeAdapter(async () => null);
    const { logger, log } = makeLogger();

    await expect(probeLocalPresence(adapter, '.archive/old', logger)).resolves.toBe('absent');

    expect(statMock).toHaveBeenCalledTimes(1);
    expect(statMock).toHaveBeenCalledWith(normalizePath('.archive/old'));
    expect(log).not.toHaveBeenCalled();
  });

  it("returns 'present' for a folder, and does not log", async () => {
    const { adapter, statMock } = makeAdapter(async () => FOLDER_STAT);
    const { logger, log } = makeLogger();

    await expect(probeLocalPresence(adapter, '.archive', logger)).resolves.toBe('present');

    expect(statMock).toHaveBeenCalledTimes(1);
    expect(statMock).toHaveBeenCalledWith(normalizePath('.archive'));
    expect(log).not.toHaveBeenCalled();
  });

  it("returns 'present' for a file, and does not log", async () => {
    const { adapter, statMock } = makeAdapter(async () => FILE_STAT);
    const { logger, log } = makeLogger();

    await expect(probeLocalPresence(adapter, 'Notes/.tooling/cfg.json', logger)).resolves.toBe(
      'present',
    );

    expect(statMock).toHaveBeenCalledTimes(1);
    expect(statMock).toHaveBeenCalledWith(normalizePath('Notes/.tooling/cfg.json'));
    expect(log).not.toHaveBeenCalled();
  });

  it("treats a stat failure as 'present' and logs it exactly once", async () => {
    const { adapter, statMock } = makeAdapter(async () => {
      throw new Error('EIO');
    });
    const { logger, log } = makeLogger();

    await expect(probeLocalPresence(adapter, '.cache-x', logger)).resolves.toBe('present');

    expect(statMock).toHaveBeenCalledTimes(1);
    expect(statMock).toHaveBeenCalledWith(normalizePath('.cache-x'));
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'local-presence: disk check failed — treating as present → .cache-x: EIO',
    );
  });

  it("treats a stat failure as 'present' when no logger is given", async () => {
    const { adapter } = makeAdapter(async () => {
      throw new Error('EIO');
    });

    await expect(probeLocalPresence(adapter, '.cache-x')).resolves.toBe('present');
  });

  it('passes the normalized path to stat while logging the path as given', async () => {
    const raw = 'Notes\\\\.archive//sub';
    const { adapter, statMock } = makeAdapter(async () => {
      throw new Error('EIO');
    });
    const { logger, log } = makeLogger();

    await expect(probeLocalPresence(adapter, raw, logger)).resolves.toBe('present');

    expect(normalizePath(raw)).not.toBe(raw);
    expect(statMock).toHaveBeenCalledTimes(1);
    expect(statMock).toHaveBeenCalledWith(normalizePath(raw));
    expect(log).toHaveBeenCalledWith(
      `local-presence: disk check failed — treating as present → ${raw}: EIO`,
    );
  });
});

describe('probeLocalPresenceAll', () => {
  it('makes no stat call and returns an empty Set for an empty input', async () => {
    const { adapter, statMock } = makeAdapter(async () => FOLDER_STAT);
    const { logger, log } = makeLogger();

    const present = await probeLocalPresenceAll(adapter, [], logger);

    expect(present).toBeInstanceOf(Set);
    expect(present.size).toBe(0);
    expect(statMock).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('keeps in flight at most LOCAL_PROBE_CONCURRENCY (8) stat calls, and more than one', async () => {
    expect(LOCAL_PROBE_CONCURRENCY).toBe(8);
    let inFlight = 0;
    let maxInFlight = 0;
    const { adapter, statMock } = makeAdapter(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return FOLDER_STAT;
    });
    const paths = Array.from({ length: 40 }, (_, i) => `.archive/dir-${i}`);

    const present = await probeLocalPresenceAll(adapter, paths);

    expect(statMock).toHaveBeenCalledTimes(40);
    expect(maxInFlight).toBeLessThanOrEqual(LOCAL_PROBE_CONCURRENCY);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(inFlight).toBe(0);
    expect(present.size).toBe(40);
  });

  it("returns exactly the paths that are not 'absent' (folder, file, failure)", async () => {
    const behavior: Record<string, () => Promise<Stat>> = {
      '.archive': async () => FOLDER_STAT,
      '.tooling/cfg.json': async () => FILE_STAT,
      '.cache-x': async () => {
        throw new Error('EIO');
      },
      '.gone-a': async () => null,
      'Notes/.gone-b': async () => null,
    };
    const { adapter, statMock } = makeAdapter((p) => behavior[p]());
    const { logger, log } = makeLogger();

    const present = await probeLocalPresenceAll(adapter, Object.keys(behavior), logger);

    expect(present).toEqual(new Set(['.archive', '.tooling/cfg.json', '.cache-x']));
    expect(statMock).toHaveBeenCalledTimes(5);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      'local-presence: disk check failed — treating as present → .cache-x: EIO',
    );
  });

  it('returns an empty Set when every path is absent', async () => {
    const { adapter, statMock } = makeAdapter(async () => null);

    const present = await probeLocalPresenceAll(adapter, ['.gone-a', '.gone-b']);

    expect(present.size).toBe(0);
    expect(statMock).toHaveBeenCalledTimes(2);
  });
});

describe('localFolderSet', () => {
  function vaultWith(paths: string[]): Vault {
    return { getAllFolders: () => paths.map((path) => ({ path })) } as unknown as Vault;
  }

  it('returns the indexed folders without the root, plus the unindexed dirs', () => {
    const vault = vaultWith(['', '/', 'Notes']);

    const result = localFolderSet(vault, new Set(['.archive', 'Notes/.tooling']));

    expect(result).toEqual(new Set(['Notes', '.archive', 'Notes/.tooling']));
  });

  it("never admits the root ('' or '/') from the unindexed dirs", () => {
    const vault = vaultWith(['Notes']);

    const result = localFolderSet(vault, new Set(['', '/', '.cache-x']));

    expect(result).toEqual(new Set(['Notes', '.cache-x']));
    expect(result.has('')).toBe(false);
    expect(result.has('/')).toBe(false);
  });

  it('returns only the unindexed dirs when the vault has no getAllFolders', () => {
    const result = localFolderSet({} as unknown as Vault, new Set(['.archive', '', '/']));

    expect(result).toEqual(new Set(['.archive']));
  });

  it('collapses a folder that is both indexed and unindexed into one entry', () => {
    const vault = vaultWith(['Notes']);

    const result = localFolderSet(vault, new Set(['Notes']));

    expect(result).toEqual(new Set(['Notes']));
    expect(result.size).toBe(1);
  });

  it('returns a new Set and leaves the unindexed dirs unchanged', () => {
    const vault = vaultWith(['Notes']);
    const unindexed = new Set(['.archive']);

    const result = localFolderSet(vault, unindexed);

    expect(result).not.toBe(unindexed);
    expect(unindexed).toEqual(new Set(['.archive']));
  });
});
