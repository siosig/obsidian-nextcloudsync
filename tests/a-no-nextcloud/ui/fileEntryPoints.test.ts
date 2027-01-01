import type { Command, EventRef, TFile as ObsidianTFile } from 'obsidian';
import { describe, it, expect } from '../../testkit';
import { FileEntryPointHost, registerFileEntryPoints } from '../../../src/ui/fileEntryPoints';
import { TFile, TFolder } from '../support/obsidian';

// Same shape as statusEntryPoints.test.ts: the wiring sits behind a minimal host interface and is exercised
// with a fake recording what it registers and opens.

type FileMenuHandler = (menu: unknown, file: unknown) => void;

interface MenuItem {
  title?: string;
  icon?: string;
  click?: () => void;
}

function makeFakeHost(opts: { activeFile?: unknown; engine?: boolean } = {}) {
  const state = { activeFile: opts.activeFile ?? null, engine: opts.engine ?? true };
  const commands: Command[] = [];
  const events = new Map<string, FileMenuHandler>();
  const registered: EventRef[] = [];
  const order: string[] = [];
  const compared: ObsidianTFile[] = [];
  const histories: ObsidianTFile[] = [];
  const host = {
    app: {
      workspace: {
        getActiveFile: () => state.activeFile,
        on(name: string, callback: FileMenuHandler) {
          events.set(name, callback);
          order.push(name);
          return { name } as unknown as EventRef;
        },
      },
    },
    registerEvent(ref: EventRef) {
      registered.push(ref);
    },
    addCommand(command: Command) {
      commands.push(command);
      order.push(command.id);
      return command;
    },
    hasEngine: () => state.engine,
    openCompare: (file: ObsidianTFile) => {
      compared.push(file);
    },
    openVersionHistory: (file: ObsidianTFile) => {
      histories.push(file);
    },
  } as unknown as FileEntryPointHost;
  registerFileEntryPoints(host);

  const openFileMenu = (file: unknown): MenuItem[] => {
    const items: MenuItem[] = [];
    const menu = {
      addItem(build: (item: unknown) => void) {
        const entry: MenuItem = {};
        const item = {
          setTitle(title: string) { entry.title = title; return item; },
          setIcon(icon: string) { entry.icon = icon; return item; },
          onClick(click: () => void) { entry.click = click; return item; },
        };
        build(item);
        items.push(entry);
        return menu;
      },
    };
    const handler = events.get('file-menu');
    if (!handler) throw new Error('file-menu handler was not registered');
    handler(menu, file);
    return items;
  };

  const check = (id: string, checking: boolean): boolean | void => {
    const callback = commands.find((c) => c.id === id)?.checkCallback;
    if (!callback) throw new Error(`command ${id} has no checkCallback`);
    return callback(checking);
  };

  return { state, commands, registered, order, compared, histories, openFileMenu, check };
}

const COMMAND_IDS = ['show-version-history', 'compare-with-remote'];
const EXTERNAL_PATHS = ['file:/tmp/a.md', '/file:/tmp/a.md', 'file:C:/a.md'];

describe('registerFileEntryPoints', () => {
  it('[SPEC:EXT-4] registers the two commands and the file menu in the same order as before', () => {
    const { commands, registered, order, compared, histories } = makeFakeHost();

    expect(order).toEqual(['show-version-history', 'file-menu', 'compare-with-remote']);
    expect(commands.map((c) => c.name)).toEqual(['Show version history', 'Compare with remote']);
    expect(registered).toHaveLength(1);
    expect(compared).toEqual([]);
    expect(histories).toEqual([]);
  });

  describe.each(EXTERNAL_PATHS)('for the external file %s', (path) => {
    it('[SPEC:EXT-4] adds no file menu item', () => {
      const { openFileMenu } = makeFakeHost();

      expect(openFileMenu(new TFile(path))).toEqual([]);
    });

    it.each(COMMAND_IDS.flatMap((id) => [[id, true], [id, false]] as const))(
      '[SPEC:EXT-4] %s is unavailable and opens nothing (checking: %s)',
      (id, checking) => {
        const { check, compared, histories } = makeFakeHost({ activeFile: new TFile(path) });

        expect(check(id, checking)).toBe(false);
        expect(compared).toEqual([]);
        expect(histories).toEqual([]);
      },
    );
  });

  describe('for a file inside the vault', () => {
    it('[SPEC:EXT-4] the file menu item opens the comparison', () => {
      const file = new TFile('notes/a.md');
      const { openFileMenu, compared } = makeFakeHost();

      const items = openFileMenu(file);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ title: 'Compare with remote', icon: 'git-compare' });
      expect(compared).toEqual([]);
      items[0].click?.();
      expect(compared).toEqual([file]);
    });

    it.each(COMMAND_IDS)('[SPEC:EXT-4] %s only reports availability while checking', (id) => {
      const { check, compared, histories } = makeFakeHost({ activeFile: new TFile('notes/a.md') });

      expect(check(id, true)).toBe(true);
      expect(compared).toEqual([]);
      expect(histories).toEqual([]);
    });

    it('[SPEC:EXT-4] show-version-history opens the history', () => {
      const file = new TFile('notes/a.md');
      const { check, compared, histories } = makeFakeHost({ activeFile: file });

      expect(check('show-version-history', false)).toBe(true);
      expect(histories).toEqual([file]);
      expect(compared).toEqual([]);
    });

    it('[SPEC:EXT-4] compare-with-remote opens the comparison', () => {
      const file = new TFile('notes/a.md');
      const { check, compared, histories } = makeFakeHost({ activeFile: file });

      expect(check('compare-with-remote', false)).toBe(true);
      expect(compared).toEqual([file]);
      expect(histories).toEqual([]);
    });
  });

  it('[SPEC:EXT-4] a folder gets no file menu item', () => {
    const { openFileMenu } = makeFakeHost();

    expect(openFileMenu(new TFolder('notes'))).toEqual([]);
  });

  it.each(COMMAND_IDS.flatMap((id) => [[id, true], [id, false]] as const))(
    '[SPEC:EXT-4] %s is unavailable without an active file (checking: %s)',
    (id, checking) => {
      const { check, compared, histories } = makeFakeHost();

      expect(check(id, checking)).toBe(false);
      expect(compared).toEqual([]);
      expect(histories).toEqual([]);
    },
  );

  it('[SPEC:EXT-4] without an engine nothing is offered, and the engine is read at event time', () => {
    const file = new TFile('notes/a.md');
    const { state, openFileMenu, check, compared, histories } = makeFakeHost({ activeFile: file, engine: false });

    expect(openFileMenu(file)).toEqual([]);
    for (const id of COMMAND_IDS) {
      expect(check(id, true)).toBe(false);
      expect(check(id, false)).toBe(false);
    }
    expect(compared).toEqual([]);
    expect(histories).toEqual([]);

    state.engine = true;
    expect(openFileMenu(file)).toHaveLength(1);
    for (const id of COMMAND_IDS) expect(check(id, true)).toBe(true);
  });
});
