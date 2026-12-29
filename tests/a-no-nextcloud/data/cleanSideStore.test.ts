// [SPEC:CSS-10][SPEC:CSS-13] CleanSideStore persistence: captures the two clean sides of a marker-conflicted note in
// its own per-device file so force-resolution can recover a real clean version. Mirrors the MergeBaseStore shape.
import { DataAdapter } from 'obsidian';
import { describe, it, expect, doubles, afterEach } from '../../testkit';
import { CleanSideStore } from '../../../src/data/CleanSideStore';
import { CleanSideSnapshot } from '../../../src/types';

function fakeAdapter(seed: Record<string, string> = {}): DataAdapter & { files: Record<string, string> } {
  const files = { ...seed };
  return {
    files,
    read: doubles.fn(async (p: string) => { if (!(p in files)) throw new Error('ENOENT'); return files[p]; }),
    write: doubles.fn(async (p: string, d: string) => { files[p] = d; }),
    exists: doubles.fn(async (p: string) => p in files),
    remove: doubles.fn(async (p: string) => { delete files[p]; }),
    rename: doubles.fn(async (f: string, t: string) => { files[t] = files[f]; delete files[f]; }),
  } as unknown as DataAdapter & { files: Record<string, string> };
}

const DIR = '.obsidian/plugins/nextcloud-sync';
const STORE = `${DIR}/conflict-clean-dev1.json`;

const snap = (over: Partial<CleanSideSnapshot> = {}): CleanSideSnapshot => ({
  local: 'LOCAL body', remote: 'REMOTE body',
  localMtime: 2000, remoteMtime: 1000, localSize: 10, remoteSize: 11, ...over,
});

describe('[SPEC:CSS-10] CleanSideStore persistence round-trip', () => {
  it('set → save → load (fresh instance) → get returns the snapshot with both clean sides', async () => {
    const adapter = fakeAdapter();
    const a = new CleanSideStore(adapter, DIR, 'dev1');
    await a.load();
    a.set('note.md', snap({ local: 'my edit', remote: 'their edit' }));
    await a.save();
    expect(adapter.files[STORE]).toBeDefined(); // persisted via tmp→rename (survives restart)

    const b = new CleanSideStore(adapter, DIR, 'dev1');
    await b.load();
    expect(b.get('note.md')).toEqual(snap({ local: 'my edit', remote: 'their edit' }));
  });

  it('delete removes the snapshot and persists the removal; size/paths reflect it', async () => {
    const adapter = fakeAdapter();
    const a = new CleanSideStore(adapter, DIR, 'dev1');
    await a.load();
    a.set('a.md', snap()); a.set('b.md', snap());
    expect(a.size()).toBe(2);
    expect(a.paths().sort()).toEqual(['a.md', 'b.md']);
    a.delete('a.md');
    await a.save();

    const b = new CleanSideStore(adapter, DIR, 'dev1');
    await b.load();
    expect(b.get('a.md')).toBeUndefined();
    expect(b.get('b.md')).toEqual(snap());
    expect(b.size()).toBe(1);
  });
});

describe('[SPEC:CSS-13] CleanSideStore robustness', () => {
  it('persists atomically via tmp→rename (no lingering tmp file after save)', async () => {
    const adapter = fakeAdapter();
    const s = new CleanSideStore(adapter, DIR, 'dev1');
    await s.load();
    s.set('n.md', snap());
    await s.save();
    expect(adapter.files[STORE]).toBeDefined();
    expect(adapter.files[`${STORE}.tmp`]).toBeUndefined(); // tmp renamed away, none left behind
  });

  it('get returns undefined for an unknown path; a corrupt file loads empty (self-healing)', async () => {
    const adapter = fakeAdapter({ [STORE]: '{ not json' });
    const s = new CleanSideStore(adapter, DIR, 'dev1');
    await s.load(); // must not throw
    expect(s.get('whatever.md')).toBeUndefined();
    expect(s.size()).toBe(0);
  });

  it('flush with no pending debounced save resolves quietly', async () => {
    const s = new CleanSideStore(fakeAdapter(), DIR, 'dev1');
    await s.load();
    await expect(s.flush()).resolves.toBeUndefined();
  });

  it('[SPEC:CSS-11] a second capture for the same path overwrites with the most recent clean sides', async () => {
    const s = new CleanSideStore(fakeAdapter(), DIR, 'dev1');
    await s.load();
    s.set('n.md', snap({ local: 'round1 local', remote: 'round1 remote' }));
    s.set('n.md', snap({ local: 'round2 local', remote: 'round2 remote' }));
    expect(s.get('n.md')).toEqual(snap({ local: 'round2 local', remote: 'round2 remote' }));
    expect(s.size()).toBe(1); // still one entry, not accumulated
  });
});

describe('[SPEC:CSS-13] CleanSideStore load and save branches', () => {
  afterEach(() => {
    doubles.useRealTimers();
    doubles.restoreAllMocks();
  });

  it('a first run (no store, no tmp) loads empty without reading or warning', async () => {
    const warn = doubles.spyOn(console, 'warn').mockImplementation(() => undefined);
    const adapter = fakeAdapter();
    await new CleanSideStore(adapter, DIR, 'dev1').load();
    expect(adapter.read).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns once when the stored JSON is corrupt', async () => {
    const warn = doubles.spyOn(console, 'warn').mockImplementation(() => undefined);
    await new CleanSideStore(fakeAdapter({ [STORE]: '{ not json' }), DIR, 'dev1').load();
    expect(warn.mock.calls).toEqual([['[CleanSideStore] Failed to parse clean-side store; starting empty']]);
  });

  it('a stored JSON null is ignored and the store stays usable', async () => {
    const s = new CleanSideStore(fakeAdapter({ [STORE]: 'null' }), DIR, 'dev1');
    await s.load();
    expect(s.get('a.md')).toBeUndefined();
  });

  it('a failed rename during tmp recovery keeps the recovered entries silently', async () => {
    const warn = doubles.spyOn(console, 'warn').mockImplementation(() => undefined);
    const adapter = fakeAdapter({ [`${STORE}.tmp`]: JSON.stringify({ 'a.md': snap({ local: 'A' }) }) });
    adapter.rename = async () => { throw new Error('EPERM'); };
    const s = new CleanSideStore(adapter, DIR, 'dev1');
    await s.load();
    expect(s.get('a.md')).toEqual(snap({ local: 'A' }));
    expect(warn).not.toHaveBeenCalled();
  });

  it('requestSave coalesces repeated calls into one write after 2000 ms', async () => {
    doubles.useFakeTimers();
    const adapter = fakeAdapter();
    const s = new CleanSideStore(adapter, DIR, 'dev1');
    s.set('a.md', snap({ local: 'A' }));
    s.requestSave();
    await doubles.advanceTimersByTimeAsync(1000);
    s.requestSave();
    await doubles.advanceTimersByTimeAsync(1999);
    expect(adapter.write).not.toHaveBeenCalled();
    await doubles.advanceTimersByTimeAsync(1);
    expect(adapter.write).toHaveBeenCalledTimes(1);
  });

  it('flush writes a pending debounced save immediately and cancels its timer', async () => {
    doubles.useFakeTimers();
    const adapter = fakeAdapter();
    const s = new CleanSideStore(adapter, DIR, 'dev1');
    s.set('a.md', snap({ local: 'A' }));
    s.requestSave();
    await s.flush();
    expect(JSON.parse(adapter.files[STORE])).toEqual({ 'a.md': snap({ local: 'A' }) });
    await doubles.advanceTimersByTimeAsync(5000);
    expect(adapter.write).toHaveBeenCalledTimes(1);
  });

  it('concurrent saves are serialized and flush waits for the one in flight', async () => {
    const adapter = fakeAdapter();
    const releases: Array<() => void> = [];
    let writes = 0;
    adapter.write = async (p: string, d: string) => {
      writes++;
      await new Promise<void>(resolve => releases.push(resolve));
      adapter.files[p] = d;
    };
    const s = new CleanSideStore(adapter, DIR, 'dev1');
    const tick = () => new Promise<void>(resolve => setImmediate(resolve));
    s.set('a.md', snap({ local: 'A' }));
    const first = s.save();
    const second = s.save();
    let flushed = false;
    const flush = s.flush().then(() => { flushed = true; });
    await tick();
    expect(writes).toBe(1);
    expect(flushed).toBe(false);
    releases[0]();
    await first;
    await tick();
    expect(writes).toBe(2);
    expect(flushed).toBe(false);
    releases[1]();
    await Promise.all([second, flush]);
    expect(flushed).toBe(true);
  });

  it('a later save replaces an existing store on an adapter whose rename refuses to overwrite', async () => {
    const adapter = fakeAdapter();
    const rename = adapter.rename.bind(adapter);
    adapter.rename = async (from: string, to: string) => {
      if (to in adapter.files) throw new Error('EEXIST');
      await rename(from, to);
    };
    const s = new CleanSideStore(adapter, DIR, 'dev1');
    s.set('a.md', snap({ local: 'A' }));
    await s.save();
    s.set('a.md', snap({ local: 'B' }));
    await s.save();
    expect(JSON.parse(adapter.files[STORE])).toEqual({ 'a.md': snap({ local: 'B' }) });
  });
});
