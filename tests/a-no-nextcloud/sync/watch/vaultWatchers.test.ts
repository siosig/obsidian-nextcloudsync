// [SPEC:EXT-2][SPEC:EXT-3] The vault listeners and files outside the vault (docs/spec.md §9.3b), plus the
// behavior they keep for vault paths.
import { describe, it, expect, beforeEach, afterEach, doubles } from '../../../testkit';
import { registerVaultWatchers, VaultWatchHost } from '../../../../src/sync/watch/vaultWatchers';
import { tmpPathFor } from '../../../../src/data/LocalAdapter';
import { TFile, TFolder } from '../../support/obsidian';

const WINDOW_MS = 2000;
const OUT = 'file:/tmp/out/note.md';
const OUT_DIR = 'file:/tmp/out/dir';

type Entry = TFile | TFolder;
type EventName = 'modify' | 'create' | 'delete' | 'rename';

function setup() {
  const listeners = new Map<string, (file: Entry, oldPath?: string) => void>();
  const engine = {
    syncSingleFile: doubles.fn(async (_p: string) => undefined),
    deleteSingleFile: doubles.fn(async (_p: string) => undefined),
    renameSingleFile: doubles.fn(async (_a: string, _b: string) => undefined),
    createSingleFolder: doubles.fn(async (_p: string) => undefined),
    deleteSingleFolder: doubles.fn(async (_p: string) => undefined),
    renameSingleFolder: doubles.fn(async (_a: string, _b: string) => undefined),
  };
  const state = { watch: true, hasEngine: true, own: new Set<string>() };
  const noteLocalEdit = doubles.fn((_p: string) => undefined);
  const registerEvent = doubles.fn();
  const host = {
    app: { vault: { on: (name: string, cb: (file: Entry, oldPath?: string) => void) => { listeners.set(name, cb); return {}; } } },
    registerEvent,
    isWatchEnabled: () => state.watch,
    getEngine: () => (state.hasEngine ? engine : undefined),
    shouldIgnore: (p: string) => state.own.has(p),
    noteLocalEdit,
  } as unknown as VaultWatchHost;
  registerVaultWatchers(host, WINDOW_MS);
  const emit = (name: EventName, file: Entry, oldPath?: string): void => listeners.get(name)!(file, oldPath);
  const calls = (): unknown[][] =>
    Object.entries(engine).flatMap(([method, fn]) => fn.mock.calls.map((args: unknown[]) => [method, ...args]));
  return { emit, engine, state, noteLocalEdit, registerEvent, calls };
}

const file = (path: string): TFile => new TFile(path);
const folder = (path: string): TFolder => new TFolder(path);
const flush = (): void => { doubles.advanceTimersByTime(WINDOW_MS * 2); };

beforeEach(() => { doubles.useFakeTimers(); });
afterEach(() => { doubles.useRealTimers(); });

describe('[SPEC:EXT-2] vault listeners ignore paths outside the vault', () => {
  // Every row spells out the old path, so that all rows share one tuple shape.
  const events: Array<[EventName, string, Entry, string | undefined]> = [
    ['modify', 'file', file(OUT), undefined],
    ['modify', 'folder', folder(OUT_DIR), undefined],
    ['create', 'file', file(OUT), undefined],
    ['create', 'folder', folder(OUT_DIR), undefined],
    ['delete', 'file', file(OUT), undefined],
    ['delete', 'folder', folder(OUT_DIR), undefined],
    ['rename', 'file', file(OUT), '/file:/tmp/out/before.md'],
    ['rename', 'folder', folder(OUT_DIR), 'file:/tmp/out/before'],
  ];

  it.each(events)('%s of an external %s reaches neither the edit clock nor the engine', (name, _kind, entry, oldPath) => {
    const h = setup();
    h.emit(name, entry, oldPath);
    flush();
    expect(h.noteLocalEdit).not.toHaveBeenCalled();
    expect(h.calls()).toEqual([]);
  });

  it.each(events)('%s of an external %s does not disturb a pending vault upload', (name, _kind, entry, oldPath) => {
    const h = setup();
    h.emit('modify', file('a.md'));
    doubles.advanceTimersByTime(WINDOW_MS - 500);
    h.emit(name, entry, oldPath);
    doubles.advanceTimersByTime(500);
    expect(h.calls()).toEqual([['syncSingleFile', 'a.md']]);
    expect(h.noteLocalEdit.mock.calls).toEqual([['a.md']]);
  });
});

describe('[SPEC:EXT-3] a rename with one end outside the vault is handed to the engine', () => {
  it.each([
    [file('new.md'), OUT, 'renameSingleFile'],
    [file(OUT), 'old.md', 'renameSingleFile'],
    [folder('new'), OUT_DIR, 'renameSingleFolder'],
    [folder(OUT_DIR), 'old', 'renameSingleFolder'],
  ] as Array<[Entry, string, string]>)('%o from %s', (entry, oldPath, method) => {
    const h = setup();
    h.emit('rename', entry, oldPath);
    flush();
    expect(h.calls()).toEqual([[method, oldPath, entry.path]]);
  });

  it('drops the pending upload of a file renamed out of the vault', () => {
    const h = setup();
    h.emit('modify', file('a.md'));
    h.emit('rename', file(OUT), 'a.md');
    flush();
    expect(h.calls()).toEqual([['renameSingleFile', 'a.md', OUT]]);
  });
});

describe('[SPEC:EXT-2] vault listeners keep their behavior for vault paths', () => {
  it('registers the four listeners with the plugin', () => {
    expect(setup().registerEvent).toHaveBeenCalledTimes(4);
  });

  it('uploads once per file, one window after the last edit', () => {
    const h = setup();
    h.emit('modify', file('a.md'));
    doubles.advanceTimersByTime(WINDOW_MS - 1);
    h.emit('modify', file('a.md'));
    h.emit('modify', file('b.md'));
    doubles.advanceTimersByTime(WINDOW_MS - 1);
    expect(h.calls()).toEqual([]);
    doubles.advanceTimersByTime(1);
    expect(h.calls()).toEqual([['syncSingleFile', 'a.md'], ['syncSingleFile', 'b.md']]);
    expect(h.noteLocalEdit.mock.calls).toEqual([['a.md'], ['a.md'], ['b.md']]);
  });

  it('ignores a folder modification', () => {
    const h = setup();
    h.emit('modify', folder('dir'));
    flush();
    expect(h.calls()).toEqual([]);
  });

  it('uploads a created file after the window without counting it as an edit', () => {
    const h = setup();
    h.emit('create', file('a.md'));
    expect(h.calls()).toEqual([]);
    flush();
    expect(h.calls()).toEqual([['syncSingleFile', 'a.md']]);
    expect(h.noteLocalEdit).not.toHaveBeenCalled();
  });

  it.each([
    ['create', folder('dir'), undefined, ['createSingleFolder', 'dir']],
    ['delete', folder('dir'), undefined, ['deleteSingleFolder', 'dir']],
    ['delete', file('a.md'), undefined, ['deleteSingleFile', 'a.md']],
    ['rename', file('b.md'), 'a.md', ['renameSingleFile', 'a.md', 'b.md']],
    ['rename', folder('new'), 'old', ['renameSingleFolder', 'old', 'new']],
  ] as Array<[EventName, Entry, string | undefined, string[]]>)('%s propagates immediately (%o)', (name, entry, oldPath, expected) => {
    const h = setup();
    h.emit(name, entry, oldPath);
    expect(h.calls()).toEqual([expected]);
  });

  const all: Array<[EventName, Entry, string | undefined]> = [
    ['modify', file('a.md'), undefined],
    ['create', file('a.md'), undefined],
    ['create', folder('a.md'), undefined],
    ['delete', file('a.md'), undefined],
    ['delete', folder('a.md'), undefined],
    ['rename', file('a.md'), 'z.md'],
    ['rename', folder('a.md'), 'z'],
  ];

  it.each(all)('%s does nothing while watching is off (%o)', (name, entry, oldPath) => {
    const h = setup();
    h.state.watch = false;
    h.emit(name, entry, oldPath);
    flush();
    expect(h.calls()).toEqual([]);
    expect(h.noteLocalEdit).not.toHaveBeenCalled();
  });

  it.each(all)('%s does nothing for the plugin\'s own write (%o)', (name, entry, oldPath) => {
    const h = setup();
    h.state.own.add(entry.path);
    h.emit(name, entry, oldPath);
    flush();
    expect(h.calls()).toEqual([]);
    expect(h.noteLocalEdit).not.toHaveBeenCalled();
  });

  it.each([
    ['modify', file(tmpPathFor('a.md')), undefined],
    ['create', file(tmpPathFor('a.md')), undefined],
    ['delete', file(tmpPathFor('a.md')), undefined],
    ['rename', file('a.md'), tmpPathFor('a.md')],
    ['rename', file(tmpPathFor('a.md')), 'a.md'],
  ] as Array<[EventName, Entry, string | undefined]>)('%s does nothing for a tmp path (%o)', (name, entry, oldPath) => {
    const h = setup();
    h.emit(name, entry, oldPath);
    flush();
    expect(h.calls()).toEqual([]);
  });

  it('does not upload a file deleted during the window', () => {
    const h = setup();
    h.emit('modify', file('a.md'));
    h.emit('delete', file('a.md'));
    flush();
    expect(h.calls()).toEqual([['deleteSingleFile', 'a.md']]);
  });

  it('drops the pending upload even when the delete is the plugin\'s own', () => {
    const h = setup();
    h.emit('modify', file('a.md'));
    h.state.own.add('a.md');
    h.emit('delete', file('a.md'));
    flush();
    expect(h.calls()).toEqual([]);
  });

  it('does not upload the old path of a file renamed during the window', () => {
    const h = setup();
    h.emit('modify', file('a.md'));
    h.emit('rename', file('b.md'), 'a.md');
    flush();
    expect(h.calls()).toEqual([['renameSingleFile', 'a.md', 'b.md']]);
  });

  it('reads the engine when the event is handled, not at registration', () => {
    const h = setup();
    h.state.hasEngine = false;
    h.emit('modify', file('a.md'));
    h.emit('delete', file('b.md'));
    expect(h.calls()).toEqual([]);
    h.state.hasEngine = true;
    flush();
    expect(h.calls()).toEqual([['syncSingleFile', 'a.md']]);
  });
});
