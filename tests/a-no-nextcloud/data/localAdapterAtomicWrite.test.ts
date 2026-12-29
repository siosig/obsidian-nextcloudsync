// atomicWrite/atomicWriteBinary must not delete the tmp file when `rename` fails AFTER the pre-existing target was
// removed: tmpPath is then the ONLY surviving copy (mobile kill / Windows AV lock / storage blip mid-rename), so
// deleting it in the catch block would lose the data outright.
import { describe, it, expect, doubles, type Mock } from '../../testkit';
import { LocalAdapter, tmpPathFor } from '../../../src/data/LocalAdapter';
import { DataAdapter, FileView } from 'obsidian';

// Fake adapter where `remove(target)` succeeds but the subsequent `rename` always throws: the crash window under test.
function makeCrashingAdapter(target: string) {
  const files = new Map<string, string | ArrayBuffer>();
  const adapter = {
    mkdir: doubles.fn(async () => undefined),
    write: doubles.fn(async (p: string, d: string) => { files.set(p, d); }),
    writeBinary: doubles.fn(async (p: string, d: ArrayBuffer) => { files.set(p, d); }),
    exists: doubles.fn(async (p: string) => files.has(p)),
    remove: doubles.fn(async (p: string) => { files.delete(p); }),
    rename: doubles.fn(async () => { throw new Error('simulated crash: rename never completed'); }),
    stat: doubles.fn(async (p: string) => {
      const v = files.get(p);
      return v instanceof ArrayBuffer ? { size: v.byteLength, mtime: 0 } : null;
    }),
  } as unknown as DataAdapter;
  return { adapter, files };
}

describe('[SPEC:G4-1] atomicWrite/atomicWriteBinary must not delete the sole surviving tmp copy on a post-remove rename failure', () => {
  it('atomicWrite: rename fails after remove(target) — tmp is kept (not deleted) and the error still propagates', async () => {
    const target = 'Notes/hello.md';
    const { adapter, files } = makeCrashingAdapter(target);
    files.set(target, 'old content'); // pre-existing target so remove(target) actually runs
    const local = new LocalAdapter(adapter);

    await expect(local.atomicWrite(target, 'new content')).rejects.toThrow('simulated crash');

    // The old target is gone (remove() ran) — losing tmp too would mean total data loss.
    expect(await adapter.exists(target)).toBe(false);
    // Exactly one file remains: the tmp file holding the new content. It must NOT have been deleted.
    const remainingPaths = [...files.keys()];
    expect(remainingPaths).toHaveLength(1);
    expect(remainingPaths[0]).toMatch(/\.ncs\.tmp$/);
    expect(files.get(remainingPaths[0])).toBe('new content');
  });

  it('atomicWriteBinary: rename fails after remove(target) — tmp is kept (not deleted) and the error still propagates', async () => {
    const target = 'attachments/img.png';
    const { adapter, files } = makeCrashingAdapter(target);
    files.set(target, new ArrayBuffer(2)); // pre-existing target so remove(target) actually runs
    const local = new LocalAdapter(adapter);
    const newData = new ArrayBuffer(4);

    await expect(local.atomicWriteBinary(target, newData)).rejects.toThrow('simulated crash');

    expect(await adapter.exists(target)).toBe(false);
    const remainingPaths = [...files.keys()];
    expect(remainingPaths).toHaveLength(1);
    expect(remainingPaths[0]).toMatch(/\.ncs\.tmp$/);
    expect((files.get(remainingPaths[0]) as ArrayBuffer).byteLength).toBe(4);
  });

  it('still cleans up tmp on a failure BEFORE the target is removed (write failure), preserving the old target untouched', async () => {
    const target = 'Notes/fail.md';
    const files = new Map<string, string>();
    const adapter = {
      mkdir: doubles.fn(async () => undefined),
      write: doubles.fn(async () => { throw new Error('disk full'); }),
      exists: doubles.fn(async (p: string) => files.has(p)),
      remove: doubles.fn(async (p: string) => { files.delete(p); }),
      rename: doubles.fn(async () => undefined),
    } as unknown as DataAdapter;
    files.set(target, 'old content');
    const local = new LocalAdapter(adapter);

    await expect(local.atomicWrite(target, 'new content')).rejects.toThrow('disk full');

    // The write to tmp itself failed, so remove(target) never ran: old content survives untouched,
    // and there is no leftover tmp file to clean up either way.
    expect(files.get(target)).toBe('old content');
  });
});

// Plain in-memory adapter whose rename succeeds, used to inspect the write options that reach the adapter.
function makeWorkingAdapter() {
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

type WriteOpts = { mtime?: number } | undefined;

describe('[SPEC:MT-1] atomicWrite/atomicWriteBinary pass the requested mtime to the adapter write', () => {
  const T = Date.UTC(2020, 0, 1);

  it('atomicWriteBinary(p, data, T) passes { mtime: T } as the third argument of adapter.writeBinary', async () => {
    const { adapter } = makeWorkingAdapter();
    const local = new LocalAdapter(adapter);

    await local.atomicWriteBinary('attachments/img.png', new ArrayBuffer(4), T);

    const opts = (adapter.writeBinary as Mock).mock.calls[0][2] as WriteOpts;
    expect(opts?.mtime).toBe(T);
  });

  it('atomicWrite(p, text, T) passes { mtime: T } as the third argument of adapter.write', async () => {
    const { adapter } = makeWorkingAdapter();
    const local = new LocalAdapter(adapter);

    await local.atomicWrite('Notes/hello.md', 'body', T);

    const opts = (adapter.write as Mock).mock.calls[0][2] as WriteOpts;
    expect(opts?.mtime).toBe(T);
  });

  it.each([
    ['omitted', undefined],
    ['zero', 0],
  ])('atomicWriteBinary with mtime %s passes no mtime to adapter.writeBinary', async (_label, mtime) => {
    const { adapter } = makeWorkingAdapter();
    const local = new LocalAdapter(adapter);

    if (mtime === undefined) await local.atomicWriteBinary('attachments/img.png', new ArrayBuffer(4));
    else await local.atomicWriteBinary('attachments/img.png', new ArrayBuffer(4), mtime);

    const opts = (adapter.writeBinary as Mock).mock.calls[0][2] as WriteOpts;
    expect(opts?.mtime).toBeUndefined();
  });

  it.each([
    ['omitted', undefined],
    ['zero', 0],
  ])('atomicWrite with mtime %s passes no mtime to adapter.write', async (_label, mtime) => {
    const { adapter } = makeWorkingAdapter();
    const local = new LocalAdapter(adapter);

    if (mtime === undefined) await local.atomicWrite('Notes/hello.md', 'body');
    else await local.atomicWrite('Notes/hello.md', 'body', mtime);

    const opts = (adapter.write as Mock).mock.calls[0][2] as WriteOpts;
    expect(opts?.mtime).toBeUndefined();
  });

  it('the mtime goes to the tmp file write, before the remove -> rename swap', async () => {
    const { adapter, files } = makeWorkingAdapter();
    files.set('Notes/hello.md', 'old');
    const local = new LocalAdapter(adapter);

    await local.atomicWrite('Notes/hello.md', 'new', T);

    const writtenPath = (adapter.write as Mock).mock.calls[0][0] as string;
    expect(writtenPath).toMatch(/\.ncs\.tmp$/);
    expect(files.get('Notes/hello.md')).toBe('new');
  });
});

describe.each([
  ['atomicWrite'],
  ['atomicWriteBinary'],
])('%s: write bookkeeping', (method) => {
  const PATH = 'Notes/sub/a.md';
  const CTIME = Date.UTC(2020, 0, 1);

  function setup(open: boolean) {
    const files = new Set<string>([PATH]);
    const adapter = {
      mkdir: doubles.fn(async () => undefined),
      write: doubles.fn(async (p: string) => { files.add(p); }),
      writeBinary: doubles.fn(async (p: string) => { files.add(p); }),
      exists: doubles.fn(async (p: string) => files.has(p)),
      remove: doubles.fn(async (p: string) => { files.delete(p); }),
      rename: doubles.fn(async (from: string, to: string) => { files.delete(from); files.add(to); }),
      stat: doubles.fn(async () => ({ size: 4, mtime: 7, ctime: 0 })),
      append: doubles.fn(async () => undefined),
    };
    const file = { path: PATH };
    const vault = { getFileByPath: () => file, modify: doubles.fn(async () => undefined), modifyBinary: doubles.fn(async () => undefined) };
    const view = Object.create(FileView.prototype) as FileView;
    view.file = file as never;
    const workspace = { iterateAllLeaves: (cb: (leaf: unknown) => void) => { if (open) cb({ view }); } };
    const local = new LocalAdapter(
      adapter as unknown as DataAdapter, vault as never, workspace as never, async () => 'settable',
    );
    const write = (path = PATH) => (method === 'atomicWrite'
      ? local.atomicWrite(path, 'text', undefined, CTIME)
      : local.atomicWriteBinary(path, new ArrayBuffer(4), undefined, CTIME));
    return { local, adapter, vault, write };
  }

  it('open file: ignores the path before writing, then corrects the creation time', async () => {
    const { local, adapter, vault, write } = setup(true);
    let ignoredAtWrite = false;
    const record = async () => { ignoredAtWrite = local.shouldIgnore(PATH); return undefined; };
    vault.modify.mockImplementation(record);
    vault.modifyBinary.mockImplementation(record);
    await write();
    expect(ignoredAtWrite).toBe(true);
    expect(adapter.append).toHaveBeenCalledWith(PATH, '', { ctime: CTIME, mtime: 7 });
  });

  it('tmp path: ignores the tmp file, the target and the parent folder, then corrects the creation time', async () => {
    const { local, adapter, write } = setup(false);
    await write();
    expect(local.shouldIgnore(tmpPathFor(PATH))).toBe(true);
    expect(local.shouldIgnore(PATH)).toBe(true);
    expect(local.shouldIgnore('Notes/sub')).toBe(true);
    expect(adapter.mkdir).toHaveBeenCalledWith('Notes/sub');
    expect(adapter.append).toHaveBeenCalledWith(PATH, '', { ctime: CTIME, mtime: 7 });
  });

  it('tmp path: a failed rename before the target existed removes the tmp file', async () => {
    const { adapter, write } = setup(false);
    adapter.exists.mockImplementation(async (p: string) => p === tmpPathFor(PATH));
    adapter.rename.mockRejectedValue(new Error('rename failed'));
    await expect(write()).rejects.toThrow('rename failed');
    expect(adapter.remove).toHaveBeenCalledWith(tmpPathFor(PATH));
  });

  it('tmp path: a failure on an over-long name is reported as such', async () => {
    const { adapter, write } = setup(false);
    adapter.rename.mockRejectedValue(new Error('ENAMETOOLONG'));
    await expect(write(`Notes/${'n'.repeat(300)}.md`)).rejects.toThrow('File name too long');
  });
});
