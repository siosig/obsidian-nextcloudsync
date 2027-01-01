// [SPEC:MB-12] MergeBaseStore persistence: stores the last-synced body per Auto Merge File as the 3-way merge base, in its own file.
import { DataAdapter } from 'obsidian';
import { describe, it, expect, doubles, afterEach } from '../../testkit';
import { MergeBaseStore } from '../../../src/data/MergeBaseStore';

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
const STORE = `${DIR}/merge-base-dev1.json`;

describe('[SPEC:MB-12] MergeBaseStore persistence round-trip', () => {
  it('set → save → load (fresh instance) → get returns the body', async () => {
    const adapter = fakeAdapter();
    const a = new MergeBaseStore(adapter, DIR, 'dev1');
    await a.load();
    a.set('note.md', 'hello\nworld');
    await a.save();
    expect(adapter.files[STORE]).toBeDefined(); // persisted via tmp→rename

    const b = new MergeBaseStore(adapter, DIR, 'dev1');
    await b.load();
    expect(b.get('note.md')).toBe('hello\nworld');
  });

  it('delete removes the base and persists the removal', async () => {
    const adapter = fakeAdapter();
    const a = new MergeBaseStore(adapter, DIR, 'dev1');
    await a.load();
    a.set('a.md', 'A'); a.set('b.md', 'B');
    a.delete('a.md');
    await a.save();

    const b = new MergeBaseStore(adapter, DIR, 'dev1');
    await b.load();
    expect(b.get('a.md')).toBeUndefined();
    expect(b.get('b.md')).toBe('B');
  });

  it('get returns undefined for an unknown path; corrupt file loads empty (self-healing)', async () => {
    const adapter = fakeAdapter({ [STORE]: '{ not json' });
    const s = new MergeBaseStore(adapter, DIR, 'dev1');
    await s.load(); // must not throw
    expect(s.get('whatever.md')).toBeUndefined();
  });
});

describe('[SPEC:MB-12] MergeBaseStore load and save branches', () => {
  afterEach(() => {
    doubles.useRealTimers();
    doubles.restoreAllMocks();
  });

  it('a first run (no store, no tmp) loads empty without reading or warning', async () => {
    const warn = doubles.spyOn(console, 'warn').mockImplementation(() => undefined);
    const adapter = fakeAdapter();
    await new MergeBaseStore(adapter, DIR, 'dev1').load();
    expect(adapter.read).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns once when the stored JSON is corrupt', async () => {
    const warn = doubles.spyOn(console, 'warn').mockImplementation(() => undefined);
    await new MergeBaseStore(fakeAdapter({ [STORE]: '{ not json' }), DIR, 'dev1').load();
    expect(warn.mock.calls).toEqual([['[MergeBaseStore] Failed to parse merge-base store; starting empty']]);
  });

  it('a stored JSON null is ignored and the store stays usable', async () => {
    const s = new MergeBaseStore(fakeAdapter({ [STORE]: 'null' }), DIR, 'dev1');
    await s.load();
    expect(s.get('a.md')).toBeUndefined();
  });

  it('a failed rename during tmp recovery keeps the recovered entries silently', async () => {
    const warn = doubles.spyOn(console, 'warn').mockImplementation(() => undefined);
    const adapter = fakeAdapter({ [`${STORE}.tmp`]: JSON.stringify({ 'a.md': 'A' }) });
    adapter.rename = async () => { throw new Error('EPERM'); };
    const s = new MergeBaseStore(adapter, DIR, 'dev1');
    await s.load();
    expect(s.get('a.md')).toEqual('A');
    expect(warn).not.toHaveBeenCalled();
  });

  it('requestSave coalesces repeated calls into one write after 2000 ms', async () => {
    doubles.useFakeTimers();
    const adapter = fakeAdapter();
    const s = new MergeBaseStore(adapter, DIR, 'dev1');
    s.set('a.md', 'A');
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
    const s = new MergeBaseStore(adapter, DIR, 'dev1');
    s.set('a.md', 'A');
    s.requestSave();
    await s.flush();
    expect(JSON.parse(adapter.files[STORE])).toEqual({ 'a.md': 'A' });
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
    const s = new MergeBaseStore(adapter, DIR, 'dev1');
    const tick = () => new Promise<void>(resolve => setImmediate(resolve));
    s.set('a.md', 'A');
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
    const s = new MergeBaseStore(adapter, DIR, 'dev1');
    s.set('a.md', 'A');
    await s.save();
    s.set('a.md', 'B');
    await s.save();
    expect(JSON.parse(adapter.files[STORE])).toEqual({ 'a.md': 'B' });
  });
});
