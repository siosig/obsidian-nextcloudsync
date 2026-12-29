// LocalAdapter.beginStaging: a ranged download appends its blocks to the hidden temp file (tmpPathFor) and replaces the
// target only after the size check, so the whole body never sits in memory (docs/spec.md §9.4b). The replacement always
// goes temp -> remove -> rename, even while the target is open in a leaf (docs/spec.md §9.5 exception for over-limit files).
import { describe, it, expect, doubles, type Mock } from '../../testkit';
import { LocalAdapter, isSyncTmpPath, tmpPathFor } from '../../../src/data/LocalAdapter';
import type { CreationTimeSupport } from '../../../src/data/creationTimeProbe';
import { DataAdapter, FileView, TFile, Vault, Workspace } from 'obsidian';

const MTIME = 1_700_000_500_000;
const CTIME = 1_700_000_000_000;
const TARGET = 'Notes/big.bin';

type WriteOpts = { mtime?: number; ctime?: number } | undefined;

const bytes = (...values: number[]): ArrayBuffer => new Uint8Array(values).buffer as ArrayBuffer;
const asArray = (data: Uint8Array | undefined): number[] | undefined => (data ? Array.from(data) : undefined);
const src = (s: CreationTimeSupport) => async () => s;

// In-memory DataAdapter holding raw bytes. `rename` refuses to overwrite an existing destination (as on Windows), so a
// swap that skips the preceding remove fails loudly. `log` records the order of the destructive calls.
function makeStagingAdapter() {
  const files = new Map<string, Uint8Array>();
  const times = new Map<string, { mtime?: number; ctime?: number }>();
  const log: string[] = [];
  const concat = (a: Uint8Array | undefined, b: ArrayBuffer): Uint8Array => {
    const out = new Uint8Array((a?.byteLength ?? 0) + b.byteLength);
    if (a) out.set(a, 0);
    out.set(new Uint8Array(b), a?.byteLength ?? 0);
    return out;
  };
  const adapter = {
    mkdir: doubles.fn(async (p: string) => { log.push(`mkdir:${p}`); }),
    writeBinary: doubles.fn(async (p: string, d: ArrayBuffer, o?: WriteOpts) => {
      files.set(p, new Uint8Array(d.slice(0)));
      times.set(p, { ...o });
    }),
    appendBinary: doubles.fn(async (p: string, d: ArrayBuffer, o?: WriteOpts) => {
      files.set(p, concat(files.get(p), d));
      times.set(p, { ...times.get(p), ...o });
    }),
    exists: doubles.fn(async (p: string) => files.has(p)),
    remove: doubles.fn(async (p: string) => {
      log.push(`remove:${p}`);
      files.delete(p);
      times.delete(p);
    }),
    rename: doubles.fn(async (from: string, to: string) => {
      log.push(`rename:${from}>${to}`);
      if (files.has(to)) throw new Error(`EEXIST: ${to}`);
      files.set(to, files.get(from)!);
      times.set(to, times.get(from) ?? {});
      files.delete(from);
      times.delete(from);
    }),
    stat: doubles.fn(async (p: string) => {
      log.push(`stat:${p}`);
      const v = files.get(p);
      if (v === undefined) return null;
      const t = times.get(p) ?? {};
      return { type: 'file', size: v.byteLength, mtime: t.mtime ?? 0, ctime: t.ctime };
    }),
  } as unknown as DataAdapter;
  return { adapter, files, times, log };
}

const mock = (fn: unknown): Mock => fn as Mock;

describe('[SPEC:RQC-6] LocalAdapter.beginStaging appends blocks to the hidden temp file and swaps it in after the size check', () => {
  it('creates nothing until the first append, and exposes tmpPathFor(target) as the temp path', async () => {
    const { adapter, files } = makeStagingAdapter();
    const local = new LocalAdapter(adapter);

    const staging = await local.beginStaging(TARGET);

    expect(staging.tmpPath).toBe(tmpPathFor(TARGET));
    expect(isSyncTmpPath(staging.tmpPath)).toBe(true);
    expect(files.size).toBe(0);
    expect(adapter.writeBinary).not.toHaveBeenCalled();
    expect(adapter.appendBinary).not.toHaveBeenCalled();
    expect(adapter.mkdir).not.toHaveBeenCalled();
  });

  it('normalizes the target path before deriving the temp path', async () => {
    const { adapter } = makeStagingAdapter();
    const local = new LocalAdapter(adapter);

    const staging = await local.beginStaging('Notes\\\\big.bin');

    expect(staging.tmpPath).toBe(tmpPathFor('Notes/big.bin'));
  });

  it('the first append creates the parent folder and writes with writeBinary; later appends use appendBinary', async () => {
    const { adapter, files, log } = makeStagingAdapter();
    const local = new LocalAdapter(adapter);
    const staging = await local.beginStaging(TARGET);

    await staging.append(bytes(1, 2));
    expect(adapter.writeBinary).toHaveBeenCalledTimes(1);
    expect(adapter.appendBinary).not.toHaveBeenCalled();
    expect(mock(adapter.writeBinary).mock.calls[0][0]).toBe(staging.tmpPath);
    expect(log).toContain('mkdir:Notes');

    await staging.append(bytes(3));
    await staging.append(bytes(4, 5));

    expect(adapter.writeBinary).toHaveBeenCalledTimes(1);
    expect(adapter.appendBinary).toHaveBeenCalledTimes(2);
    expect(mock(adapter.appendBinary).mock.calls[0][0]).toBe(staging.tmpPath);
    expect(asArray(files.get(staging.tmpPath))).toEqual([1, 2, 3, 4, 5]);
    expect(adapter.mkdir).toHaveBeenCalledTimes(1);
    expect(files.has(TARGET)).toBe(false);
  });

  it('commit replaces the target with the staged bytes, removes the temp file, and runs remove -> rename -> stat', async () => {
    const { adapter, files, log } = makeStagingAdapter();
    files.set(TARGET, new Uint8Array([9, 9, 9, 9, 9, 9]));
    const local = new LocalAdapter(adapter);
    const staging = await local.beginStaging(TARGET);
    await staging.append(bytes(1, 2));
    await staging.append(bytes(3));
    log.length = 0;

    await staging.commit(3);

    expect(asArray(files.get(TARGET))).toEqual([1, 2, 3]);
    expect(files.has(staging.tmpPath)).toBe(false);
    expect(log).toEqual([`remove:${TARGET}`, `rename:${staging.tmpPath}>${TARGET}`, `stat:${TARGET}`]);
  });

  it('commit does not call remove when the target is absent', async () => {
    const { adapter, files } = makeStagingAdapter();
    const local = new LocalAdapter(adapter);
    const staging = await local.beginStaging(TARGET);
    await staging.append(bytes(1, 2, 3));

    await staging.commit(3);

    expect(adapter.remove).not.toHaveBeenCalled();
    expect(asArray(files.get(TARGET))).toEqual([1, 2, 3]);
    expect(files.has(staging.tmpPath)).toBe(false);
  });

  it('commit with a size that differs from the swapped-in file throws the write-back verification error', async () => {
    const { adapter, files } = makeStagingAdapter();
    const local = new LocalAdapter(adapter);
    const staging = await local.beginStaging(TARGET);
    await staging.append(bytes(1, 2, 3));

    await expect(staging.commit(5)).rejects.toThrow(`write-back verification failed for ${TARGET}: expected 5 bytes, found 3`);

    // The swap already happened: the wrong-sized file stays at the target for the next sync to compare, never at the temp path.
    expect(files.has(staging.tmpPath)).toBe(false);
  });

  it('a zero-byte commit with no append creates an empty target', async () => {
    const { adapter, files } = makeStagingAdapter();
    const local = new LocalAdapter(adapter);
    const staging = await local.beginStaging(TARGET);

    await staging.commit(0);

    expect(files.get(TARGET)?.byteLength).toBe(0);
    expect(files.has(staging.tmpPath)).toBe(false);
    expect(adapter.writeBinary).toHaveBeenCalledTimes(1);
    expect((mock(adapter.writeBinary).mock.calls[0][1] as ArrayBuffer).byteLength).toBe(0);
  });

  describe('discard', () => {
    it('removes the temp file after a started transfer and leaves the target untouched', async () => {
      const { adapter, files } = makeStagingAdapter();
      files.set(TARGET, new Uint8Array([7]));
      const local = new LocalAdapter(adapter);
      const staging = await local.beginStaging(TARGET);
      await staging.append(bytes(1, 2));
      await staging.append(bytes(3));

      await staging.discard();

      expect(files.has(staging.tmpPath)).toBe(false);
      expect(asArray(files.get(TARGET))).toEqual([7]);
    });

    it('changes nothing when no block was appended (the guard of docs/spec.md §9.3a only reads)', async () => {
      const { adapter, files, log } = makeStagingAdapter();
      const local = new LocalAdapter(adapter);
      const staging = await local.beginStaging(TARGET);

      await staging.discard();

      expect(files.size).toBe(0);
      expect(log).toEqual([]);
      expect(adapter.remove).not.toHaveBeenCalled();
    });

    it('is idempotent', async () => {
      const { adapter } = makeStagingAdapter();
      const local = new LocalAdapter(adapter);
      const staging = await local.beginStaging(TARGET);
      await staging.append(bytes(1));

      await staging.discard();
      await expect(staging.discard()).resolves.toBeUndefined();

      expect(adapter.remove).toHaveBeenCalledTimes(1);
    });

    it('never throws: a failing remove is logged with console.warn', async () => {
      const { adapter } = makeStagingAdapter();
      const warn = doubles.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const local = new LocalAdapter(adapter);
        const staging = await local.beginStaging(TARGET);
        await staging.append(bytes(1));
        mock(adapter.remove).mockRejectedValueOnce(new Error('disk locked'));

        await expect(staging.discard()).resolves.toBeUndefined();

        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('is harmless after a successful commit and keeps the committed target', async () => {
      const { adapter, files } = makeStagingAdapter();
      const local = new LocalAdapter(adapter);
      const staging = await local.beginStaging(TARGET);
      await staging.append(bytes(1, 2));
      await staging.commit(2);

      await expect(staging.discard()).resolves.toBeUndefined();

      expect(asArray(files.get(TARGET))).toEqual([1, 2]);
    });
  });

  describe('a finished staging rejects further use', () => {
    it.each(['commit', 'discard', 'failed commit'] as const)('append and commit throw "staging already finished" after %s', async (how) => {
      const { adapter } = makeStagingAdapter();
      const local = new LocalAdapter(adapter);
      const staging = await local.beginStaging(TARGET);
      await staging.append(bytes(1, 2));
      if (how === 'commit') await staging.commit(2);
      else if (how === 'discard') await staging.discard();
      else await expect(staging.commit(99)).rejects.toThrow('write-back verification failed');

      await expect(staging.append(bytes(3))).rejects.toThrow(`staging already finished: ${TARGET}`);
      await expect(staging.commit(3)).rejects.toThrow(`staging already finished: ${TARGET}`);
    });
  });

  describe('write options', () => {
    it('passes mtime and ctime to both writeBinary (first block) and appendBinary (later blocks) on a settable platform', async () => {
      const { adapter, times } = makeStagingAdapter();
      const local = new LocalAdapter(adapter, undefined, undefined, src('settable'));
      const staging = await local.beginStaging(TARGET, MTIME, CTIME);

      await staging.append(bytes(1));
      await staging.append(bytes(2));
      await staging.append(bytes(3));

      expect(mock(adapter.writeBinary).mock.calls[0][2]).toEqual({ mtime: MTIME, ctime: CTIME });
      expect(mock(adapter.appendBinary).mock.calls[0][2]).toEqual({ mtime: MTIME, ctime: CTIME });
      expect(mock(adapter.appendBinary).mock.calls[1][2]).toEqual({ mtime: MTIME, ctime: CTIME });
      expect(times.get(staging.tmpPath)).toEqual({ mtime: MTIME, ctime: CTIME });
    });

    it('omits ctime when the platform cannot set it, but still passes mtime', async () => {
      const { adapter } = makeStagingAdapter();
      const local = new LocalAdapter(adapter, undefined, undefined, src('readOnly'));
      const staging = await local.beginStaging(TARGET, MTIME, CTIME);

      await staging.append(bytes(1));
      await staging.append(bytes(2));

      expect(mock(adapter.writeBinary).mock.calls[0][2]).toEqual({ mtime: MTIME });
      expect(mock(adapter.appendBinary).mock.calls[0][2]).toEqual({ mtime: MTIME });
    });

    it.each([
      ['omitted', undefined],
      ['zero', 0],
    ])('passes no options argument when mtime is %s and no ctime is given', async (_label, mtime) => {
      const { adapter } = makeStagingAdapter();
      const local = new LocalAdapter(adapter, undefined, undefined, src('settable'));
      const staging = await local.beginStaging(TARGET, mtime);

      await staging.append(bytes(1));
      await staging.append(bytes(2));

      expect(mock(adapter.writeBinary).mock.calls[0]).toHaveLength(2);
      expect(mock(adapter.appendBinary).mock.calls[0]).toHaveLength(2);
    });

    it('re-applies the creation time after the swap when the stored value is off (file-time tunneling)', async () => {
      const { adapter, files } = makeStagingAdapter();
      const append = doubles.fn(async () => undefined);
      (adapter as unknown as { append: Mock }).append = append;
      mock(adapter.stat).mockImplementation(async (p: string) => {
        const v = files.get(p);
        return v === undefined ? null : { type: 'file', size: v.byteLength, mtime: MTIME, ctime: CTIME + 60_000 };
      });
      const local = new LocalAdapter(adapter, undefined, undefined, src('settable'));
      const staging = await local.beginStaging(TARGET, MTIME, CTIME);
      await staging.append(bytes(1, 2));

      await staging.commit(2);

      expect(append).toHaveBeenCalledWith(TARGET, '', { ctime: CTIME, mtime: MTIME });
    });
  });

  describe('ignore list', () => {
    it('re-arms the ignore of the temp path on every append, and ignores the temp path and the target on commit', async () => {
      const { adapter } = makeStagingAdapter();
      const local = new LocalAdapter(adapter);
      const ignore = doubles.spyOn(local, 'ignore');
      const staging = await local.beginStaging(TARGET);

      await staging.append(bytes(1));
      await staging.append(bytes(2));
      await staging.append(bytes(3));
      const tmpIgnoresBeforeCommit = ignore.mock.calls.filter(([p]) => p === staging.tmpPath).length;
      await staging.commit(3);

      expect(tmpIgnoresBeforeCommit).toBeGreaterThanOrEqual(3);
      expect(local.shouldIgnore(staging.tmpPath)).toBe(true);
      expect(local.shouldIgnore(TARGET)).toBe(true);
      local.dispose();
    });
  });

  describe('errors', () => {
    it('append rethrows an adapter failure unchanged and keeps the temp file for discard() to remove', async () => {
      const { adapter, files } = makeStagingAdapter();
      const local = new LocalAdapter(adapter);
      const staging = await local.beginStaging(TARGET);
      await staging.append(bytes(1, 2));
      mock(adapter.appendBinary).mockRejectedValueOnce(new Error('disk full'));

      await expect(staging.append(bytes(3))).rejects.toThrow('disk full');
      expect(files.has(staging.tmpPath)).toBe(true);

      await staging.discard();
      expect(files.has(staging.tmpPath)).toBe(false);
    });

    it('append translates a write failure into the name-too-long error when the target name exceeds NAME_MAX', async () => {
      const { adapter } = makeStagingAdapter();
      const local = new LocalAdapter(adapter);
      const longTarget = `Notes/${'a'.repeat(300)}.bin`;
      const staging = await local.beginStaging(longTarget);
      mock(adapter.writeBinary).mockRejectedValueOnce(new Error('ENAMETOOLONG'));

      await expect(staging.append(bytes(1))).rejects.toThrow(/^File name too long \(304 bytes \/ max 255 bytes\)/);
    });

    it('a failed first write still lets discard() remove a partially written temp file', async () => {
      const { adapter, files } = makeStagingAdapter();
      const local = new LocalAdapter(adapter);
      const staging = await local.beginStaging(TARGET);
      mock(adapter.writeBinary).mockImplementationOnce(async (p: string, d: ArrayBuffer) => {
        files.set(p, new Uint8Array(d.slice(0, 1)));
        throw new Error('disk full');
      });

      await expect(staging.append(bytes(1, 2, 3))).rejects.toThrow('disk full');
      await staging.discard();

      expect(files.has(staging.tmpPath)).toBe(false);
    });

    it('commit removes the temp file and keeps the target when the failure happens before the target was removed', async () => {
      const { adapter, files } = makeStagingAdapter();
      const local = new LocalAdapter(adapter);
      const staging = await local.beginStaging(TARGET);
      await staging.append(bytes(1, 2));
      // Target absent, so no remove(target) runs and the failing rename leaves the old state intact.
      mock(adapter.rename).mockRejectedValueOnce(new Error('rename blocked'));

      await expect(staging.commit(2)).rejects.toThrow('rename blocked');

      expect(files.has(staging.tmpPath)).toBe(false);
      expect(files.has(TARGET)).toBe(false);
    });

    it('commit keeps the temp file (the only copy of the new content) when rename fails after remove(target)', async () => {
      const { adapter, files } = makeStagingAdapter();
      files.set(TARGET, new Uint8Array([9]));
      const local = new LocalAdapter(adapter);
      const staging = await local.beginStaging(TARGET);
      await staging.append(bytes(1, 2));
      mock(adapter.rename).mockRejectedValueOnce(new Error('simulated crash: rename never completed'));

      await expect(staging.commit(2)).rejects.toThrow('simulated crash');

      expect(files.has(TARGET)).toBe(false);
      expect(asArray(files.get(staging.tmpPath))).toEqual([1, 2]);
    });
  });

  // A previous interrupted transfer (app killed mid-download) can leave the temp file behind. It is never synced
  // (isSyncTmpPath) and the first block of the next transfer overwrites it instead of appending to the stale bytes.
  it('[SPEC:RQC-6] a leftover temp file from an interrupted transfer is overwritten by the first append, so the target holds only the new content', async () => {
    const { adapter, files } = makeStagingAdapter();
    const tmpPath = tmpPathFor(TARGET);
    files.set(tmpPath, new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0xde, 0xad, 0xbe, 0xef]));
    const local = new LocalAdapter(adapter);
    const staging = await local.beginStaging(TARGET);
    expect(staging.tmpPath).toBe(tmpPath);
    expect(isSyncTmpPath(tmpPath)).toBe(true);

    await staging.append(bytes(1, 2));
    await staging.append(bytes(3));
    await staging.commit(3);

    expect(adapter.writeBinary).toHaveBeenCalledTimes(1);
    expect(asArray(files.get(TARGET))).toEqual([1, 2, 3]);
    expect(files.has(tmpPath)).toBe(false);
  });
});

// TFile double (the real TFile has no public constructor usable from test code).
function makeTFile(path: string): TFile {
  return { path } as unknown as TFile;
}

// Workspace double whose single leaf shows `openPath`. FileView is abstract, so the instance is built via its
// prototype; LocalAdapter's `instanceof FileView` check only needs the prototype chain to match.
function makeOpenWorkspace(file: TFile): Workspace {
  const view = Object.create(FileView.prototype) as FileView;
  view.file = file;
  return {
    iterateAllLeaves: (callback: (leaf: { view: FileView }) => void) => [{ view }].forEach(callback),
  } as unknown as Workspace;
}

// Same file held by a DEFERRED (background) leaf: no FileView, the path comes from the serialized view state.
function makeDeferredWorkspace(openPath: string): Workspace {
  const leaf = {
    view: { getViewType: () => 'markdown' } as Record<string, unknown>,
    isDeferred: true,
    getViewState: () => ({ type: 'markdown', state: { file: openPath } }),
  };
  return {
    iterateAllLeaves: (callback: (leaf: unknown) => void) => [leaf].forEach(callback),
  } as unknown as Workspace;
}

function makeVault(file: TFile) {
  const modify = doubles.fn(async () => undefined);
  const modifyBinary = doubles.fn(async () => undefined);
  const vault = {
    adapter: undefined as unknown as DataAdapter,
    getAbstractFileByPath: () => file,
    getFileByPath: (p: string) => (p === file.path ? file : null),
    getFiles: () => [file],
    trash: doubles.fn(),
    modify,
    modifyBinary,
  } as unknown as Vault;
  return { vault, modify, modifyBinary };
}

describe('[SPEC:RQC-13] commit replaces the target by temp -> remove -> rename even while it is open in a leaf', () => {
  it.each([
    ['a foreground leaf', (file: TFile) => makeOpenWorkspace(file)],
    ['a deferred (background) leaf', (file: TFile) => makeDeferredWorkspace(file.path)],
  ])('replaces the file held by %s without Vault.modifyBinary', async (_label, makeWorkspace) => {
    const file = makeTFile(TARGET);
    const { adapter, files, log } = makeStagingAdapter();
    files.set(TARGET, new Uint8Array([9, 9]));
    const { vault, modify, modifyBinary } = makeVault(file);
    const local = new LocalAdapter(adapter, vault, makeWorkspace(file));
    const staging = await local.beginStaging(TARGET);
    await staging.append(bytes(1, 2));
    await staging.append(bytes(3));
    log.length = 0;

    await staging.commit(3);

    expect(modifyBinary).not.toHaveBeenCalled();
    expect(modify).not.toHaveBeenCalled();
    expect(log).toEqual([`remove:${TARGET}`, `rename:${staging.tmpPath}>${TARGET}`, `stat:${TARGET}`]);
    expect(asArray(files.get(TARGET))).toEqual([1, 2, 3]);
    expect(files.has(staging.tmpPath)).toBe(false);
  });

  it('a target that is not open takes the same path (single replacement route)', async () => {
    const file = makeTFile('Notes/other.md');
    const { adapter, files, log } = makeStagingAdapter();
    files.set(TARGET, new Uint8Array([9]));
    const { vault, modifyBinary } = makeVault(file);
    const local = new LocalAdapter(adapter, vault, makeOpenWorkspace(file));
    const staging = await local.beginStaging(TARGET);
    await staging.append(bytes(1, 2));
    log.length = 0;

    await staging.commit(2);

    expect(modifyBinary).not.toHaveBeenCalled();
    expect(log).toEqual([`remove:${TARGET}`, `rename:${staging.tmpPath}>${TARGET}`, `stat:${TARGET}`]);
    expect(asArray(files.get(TARGET))).toEqual([1, 2]);
  });
});
