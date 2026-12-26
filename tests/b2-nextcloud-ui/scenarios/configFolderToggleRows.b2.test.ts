// [SPEC:DSD-11] [SPEC:DSD-12] [SPEC:DSD-13] [SPEC:DSD-14] The real Sync config folder toggle, clicked in the real Obsidian.
// Layer a has no Obsidian re-render, so a row appearing on the screen can only be seen here in b-2.
import { browser, expect } from '@wdio/globals';
import { requireUiEnv } from '../support/env';

const ui = requireUiEnv();

const PLUGIN_ID = 'nextcloud-sync';
const PROBE_ID = 'ncs-rowset-probe';
const PROBE_NAME = 'Row set probe';
const WARNING_PREFIX = 'Dangerous: syncing a community plugin';
// The labels of src/sync/ConfigSyncResolver.ts (b-2 does not load src/).
const CATEGORY_ROWS = ['Bookmarks', 'Other settings (appearance, themes, hotkeys, core plugins)'];

// Obsidian-side shapes. Only the parts this file touches; the real objects are internal to Obsidian and the plugin.
interface VaultAdapterLike {
  exists(path: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  write(path: string, data: string): Promise<void>;
  rmdir(path: string, recursive: boolean): Promise<void>;
}

interface AppHandle {
  vault: { configDir: string; adapter: VaultAdapterLike };
}

// The stored settings this file writes or presses; each test saves them first and puts them back in `finally`.
interface StoredSettings {
  syncConfigFolder: boolean;
  configSync: { bookmarks: boolean; others: boolean };
  syncedCommunityPlugins: string[];
  username: string;
  watchOnChangeEnabled: boolean;
  maxRequestSizeMB: number;
}

interface NcsPluginLike {
  settings: StoredSettings;
  saveSettings(): Promise<void>;
}

interface SettingsTabLike {
  id: string;
  containerEl: HTMLElement;
  update(): void;
}

interface SettingModalLike {
  activeTab?: SettingsTabLike | null;
  pluginTabs: SettingsTabLike[];
  searchComponent?: { setValue(value: string): void; getValue(): string };
  searchResultsEl?: HTMLElement;
  refreshSearch(): void;
  open(): Promise<void>;
  openTabById(id: string): void;
  close(): void;
}

interface AppInternals extends AppHandle {
  setting: SettingModalLike;
  plugins: { plugins: Record<string, NcsPluginLike | undefined> };
}

interface RowRef {
  el: HTMLElement;
  identity: string;
}

interface WaitResult {
  ok: boolean;
  elapsedMs: number;
}

interface SwitchObservation {
  apiVersion: string;
  focusedAtClick: boolean;
  storedFlipped: boolean;
  rowsAppeared: boolean;
  rowsElapsedMs: number;
  actualRows: string[];
  expectedRows: string[];
  screenRows: string[];
  insideScroller: boolean;
  scrollTopBefore: number;
  scrollTopAfter: number;
  configSync: { bookmarks: boolean; others: boolean };
  syncedCommunityPlugins: string[];
  bookmarksEnabled: boolean | null;
  othersEnabled: boolean | null;
}

// What `installProbe` registers on `window.__ncsRowSetProbe`. A later `it` reads it inside its own `executeObsidian`:
//   const probe = (window as unknown as { __ncsRowSetProbe: RowSetProbe }).__ncsRowSetProbe;
interface RowSetProbe {
  wait(ms: number): Promise<void>;
  waitFor(pred: () => boolean, timeoutMs?: number, stepMs?: number): Promise<WaitResult>;
  openTab(app: AppHandle): Promise<SettingsTabLike>;
  identity(row: HTMLElement): string;
  isShown(el: HTMLElement): boolean;
  configGroupRows(app: AppHandle, tab: SettingsTabLike): RowRef[];
  allRowIdentities(tab: SettingsTabLike): string[];
  expectedRows(on: boolean, plugins: string[]): string[];
  rowsMatch(actual: string[], expected: string[]): boolean;
  toggleLabel(row: HTMLElement): HTMLElement | null;
  clickMaster(app: AppHandle, tab: SettingsTabLike, focus: boolean): { focusedAtClick: boolean };
  scroller(el: HTMLElement): HTMLElement | null;
  insideScroller(row: HTMLElement, within?: HTMLElement | null): boolean;
  isEnabledToggle(row: HTMLElement): boolean;
  arrange(app: AppHandle, master: boolean, plugins: string[]): Promise<SettingsTabLike>;
  switchAndObserve(app: AppHandle, to: boolean, plugins: string[], focus: boolean): Promise<SwitchObservation>;
  // Shared by every `it`: look up the plugin and its open tab, save the stored state, list the search results, clean up.
  getPlugin(app: AppHandle): NcsPluginLike;
  findTab(app: AppHandle): SettingsTabLike | undefined;
  captureSettings(app: AppHandle): StoredSettings;
  searchResults(app: AppHandle): string[];
  cleanUp(app: AppHandle, original: StoredSettings, probeDir?: string): Promise<void>;
}

// The function given to `executeObsidian` is sent to Obsidian as text, so it cannot see this file's constants or
// functions: the constants are passed as arguments, and the helpers call each other inside the one function.
// Only `arrange` may write the settings and rebuild the tab; the helpers that act as the user never do.
async function installProbe(): Promise<void> {
  await browser.executeObsidian(
    ({ app, obsidian }, pluginId: string, warningPrefix: string, categoryRows: string[]) => {
      const apiVersion = String(obsidian.apiVersion);
      const MASTER_ROW = 'Sync config folder';
      const getInternals = (a: AppHandle): AppInternals => a as unknown as AppInternals;

      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

      const waitFor = async (pred: () => boolean, timeoutMs = 1000, stepMs = 50): Promise<WaitResult> => {
        const start = Date.now();
        for (;;) {
          if (pred()) return { ok: true, elapsedMs: Date.now() - start };
          if (Date.now() - start >= timeoutMs) return { ok: false, elapsedMs: Date.now() - start };
          await wait(stepMs);
        }
      };

      const openTab = async (a: AppHandle): Promise<SettingsTabLike> => {
        const setting = getInternals(a).setting;
        await setting.open();
        setting.openTabById(pluginId);
        await wait(600);
        const tab = setting.pluginTabs.find((t) => t.id === pluginId);
        if (!tab) throw new Error(`openTab: no settings tab with id ${pluginId} (Obsidian ${apiVersion})`);
        return tab;
      };

      // A notice row has no `.setting-item-name`, so fall back to its whole text.
      const identity = (row: HTMLElement): string => {
        const name = row.querySelector('.setting-item-name')?.textContent?.trim();
        return name ? name : (row.textContent ?? '').trim();
      };

      const isShown = (el: HTMLElement): boolean => el.getClientRects().length > 0;

      const configGroupRows = (a: AppHandle, tab: SettingsTabLike): RowRef[] => {
        const heading = `Config folder (${getInternals(a).vault.configDir})`;
        const group = Array.from(tab.containerEl.querySelectorAll<HTMLElement>('.setting-group')).find(
          (g) => (g.querySelector('.setting-item-heading .setting-item-name')?.textContent ?? '').trim() === heading,
        );
        if (!group) return [];
        return Array.from(group.querySelectorAll<HTMLElement>('.setting-items > .setting-item'))
          .filter((el) => isShown(el))
          .map((el) => ({ el, identity: identity(el) }));
      };

      const allRowIdentities = (tab: SettingsTabLike): string[] =>
        Array.from(tab.containerEl.querySelectorAll<HTMLElement>('.setting-item'))
          .filter((el) => isShown(el))
          .map((el) => identity(el));

      const expectedRows = (on: boolean, plugins: string[]): string[] =>
        on ? [MASTER_ROW, ...categoryRows, warningPrefix, ...plugins, 'Choose plugins…'] : [MASTER_ROW];

      const rowsMatch = (actual: string[], expected: string[]): boolean =>
        actual.length === expected.length &&
        actual.every((a, i) => (expected[i] === warningPrefix ? a.startsWith(warningPrefix) : a === expected[i]));

      const toggleLabel = (row: HTMLElement): HTMLElement | null =>
        row.querySelector<HTMLElement>('.setting-item-control label.checkbox-container');

      // The row is looked up again on every call: a re-render replaces the elements, so an earlier reference is stale.
      const clickMaster = (a: AppHandle, tab: SettingsTabLike, focus: boolean): { focusedAtClick: boolean } => {
        const row = configGroupRows(a, tab).find((r) => r.identity === MASTER_ROW);
        if (!row) throw new Error(`clickMaster: no "${MASTER_ROW}" row in the config folder group (Obsidian ${apiVersion})`);
        const label = toggleLabel(row.el);
        if (!label) throw new Error(`clickMaster: the "${MASTER_ROW}" row has no toggle label (Obsidian ${apiVersion})`);
        const doc = tab.containerEl.ownerDocument;
        if (focus) {
          label.focus();
        } else {
          // The label pressed in the previous step keeps the focus, which would make this press take the other branch.
          (doc.activeElement as HTMLElement | null)?.blur();
        }
        const focusedAtClick = row.el.contains(doc.activeElement);
        label.click();
        return { focusedAtClick };
      };

      const scroller = (el: HTMLElement): HTMLElement | null => {
        const view = el.ownerDocument.defaultView ?? window;
        for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
          const overflowY = view.getComputedStyle(cur).overflowY;
          if ((overflowY === 'auto' || overflowY === 'scroll') && cur.scrollHeight > cur.clientHeight) return cur;
        }
        return null;
      };

      // `within` is for a screen that stops scrolling once rows are removed: the caller passes the scroller it found
      // before the switch. Without it the nearest scroller of the row is used, and no scroller means false.
      const insideScroller = (row: HTMLElement, within?: HTMLElement | null): boolean => {
        const sc = within === undefined ? scroller(row) : within;
        if (!sc) return false;
        const s = sc.getBoundingClientRect();
        const r = row.getBoundingClientRect();
        return s.top - 1 <= r.top && r.bottom <= s.bottom + 1;
      };

      const isEnabledToggle = (row: HTMLElement): boolean => toggleLabel(row)?.classList.contains('is-enabled') ?? false;

      const findTab = (a: AppHandle): SettingsTabLike | undefined =>
        getInternals(a).setting.pluginTabs.find((t) => t.id === pluginId);

      const getPlugin = (a: AppHandle): NcsPluginLike => {
        const plugin = getInternals(a).plugins.plugins[pluginId];
        if (!plugin) throw new Error(`no plugin ${pluginId} is loaded (Obsidian ${apiVersion})`);
        return plugin;
      };

      // The shared precondition: write the stored state, save it, rebuild the tab, and require the rows of that state.
      // This is the only place besides a test's own clean-up that rebuilds the tab.
      const arrange = async (a: AppHandle, master: boolean, plugins: string[]): Promise<SettingsTabLike> => {
        const plugin = getPlugin(a);
        plugin.settings.syncConfigFolder = master;
        plugin.settings.configSync = { bookmarks: false, others: true };
        plugin.settings.syncedCommunityPlugins = [...plugins];
        await plugin.saveSettings();
        const known = findTab(a);
        const isOpen =
          known !== undefined &&
          getInternals(a).setting.activeTab === known &&
          known.containerEl.isConnected &&
          isShown(known.containerEl);
        const tab = known !== undefined && isOpen ? known : await openTab(a);
        const doc = tab.containerEl.ownerDocument;
        const masterRow = (): RowRef | undefined => configGroupRows(a, tab).find((r) => r.identity === MASTER_ROW);
        // A re-render leaves a row that holds the focus as it is, so nothing may hold it while the tab is rebuilt.
        (doc.activeElement as HTMLElement | null)?.blur();
        tab.update();
        await wait(400);
        // The toggle has to SHOW `master` too. A row that was kept still shows the state of the previous press, and the
        // next press would then store the value that is already stored. If it does not match, press it once the way a
        // user does (that stores `master` as well) and rebuild again.
        const shown = masterRow();
        if (shown && isEnabledToggle(shown.el) !== master) {
          clickMaster(a, tab, false);
          await wait(300);
          (doc.activeElement as HTMLElement | null)?.blur();
          tab.update();
          await wait(400);
        }
        const expected = expectedRows(master, plugins);
        const matched = await waitFor(() => rowsMatch(configGroupRows(a, tab).map((r) => r.identity), expected), 1000);
        if (!matched.ok) {
          const actual = configGroupRows(a, tab).map((r) => r.identity);
          throw new Error(
            `arrange(${master}, ${JSON.stringify(plugins)}): the precondition rows were not reached ` +
              `(Obsidian ${apiVersion}). actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`,
          );
        }
        const settled = masterRow();
        if (!settled || isEnabledToggle(settled.el) !== master || plugin.settings.syncConfigFolder !== master) {
          throw new Error(
            `arrange(${master}): the toggle shows ${settled ? isEnabledToggle(settled.el) : 'no row'} but the stored value is ` +
              `${plugin.settings.syncConfigFolder} (Obsidian ${apiVersion}); the precondition is not coherent`,
          );
        }
        return tab;
      };

      // One real press of the toggle, and everything the tests assert about it.
      const switchAndObserve = async (
        a: AppHandle,
        to: boolean,
        plugins: string[],
        focus: boolean,
      ): Promise<SwitchObservation> => {
        const plugin = getPlugin(a);
        const tab = findTab(a);
        if (!tab) throw new Error(`switchAndObserve: the settings tab is not open (Obsidian ${apiVersion})`);
        const before = configGroupRows(a, tab).find((r) => r.identity === MASTER_ROW);
        if (!before) throw new Error(`switchAndObserve: no "${MASTER_ROW}" row to press (Obsidian ${apiVersion})`);
        // A press stores the opposite of what the toggle shows; if it already shows `to`, nothing would change and the
        // test would blame the plugin for a precondition that arrange failed to build.
        if (isEnabledToggle(before.el) === to) {
          throw new Error(
            `switchAndObserve: the toggle already shows ${to ? 'ON' : 'OFF'}, so a press cannot store ${to} (Obsidian ${apiVersion})`,
          );
        }
        before.el.scrollIntoView({ block: 'center' });
        await wait(100);
        const scrollEl = scroller(before.el);
        if (!scrollEl) {
          throw new Error(`switchAndObserve: the screen does not scroll, so the scroll position cannot be checked (Obsidian ${apiVersion})`);
        }
        const scrollTopBefore = scrollEl.scrollTop;

        const { focusedAtClick } = clickMaster(a, tab, focus);

        const stored = await waitFor(() => plugin.settings.syncConfigFolder === to, 1000);
        const expected = expectedRows(to, plugins);
        const appeared = await waitFor(
          () => rowsMatch(configGroupRows(a, tab).map((r) => r.identity), expected),
          1000,
        );

        const rowsAfter = configGroupRows(a, tab);
        const masterAfter = rowsAfter.find((r) => r.identity === MASTER_ROW);
        const within = masterAfter ? (scroller(masterAfter.el) ?? (scrollEl.isConnected ? scrollEl : null)) : null;
        const toggleOf = (name: string): boolean | null => {
          const r = rowsAfter.find((x) => x.identity === name);
          return r ? isEnabledToggle(r.el) : null;
        };
        return {
          apiVersion,
          focusedAtClick,
          storedFlipped: stored.ok,
          rowsAppeared: appeared.ok,
          rowsElapsedMs: appeared.elapsedMs,
          actualRows: rowsAfter.map((r) => r.identity),
          expectedRows: expected,
          screenRows: allRowIdentities(tab),
          insideScroller: masterAfter ? insideScroller(masterAfter.el, within) : false,
          scrollTopBefore,
          scrollTopAfter: (within ?? scrollEl).scrollTop,
          configSync: structuredClone(plugin.settings.configSync),
          syncedCommunityPlugins: [...plugin.settings.syncedCommunityPlugins],
          bookmarksEnabled: to ? toggleOf(categoryRows[0]) : null,
          othersEnabled: to ? toggleOf(categoryRows[1]) : null,
        };
      };

      const captureSettings = (a: AppHandle): StoredSettings => {
        const s = getPlugin(a).settings;
        return {
          syncConfigFolder: s.syncConfigFolder,
          configSync: structuredClone(s.configSync),
          syncedCommunityPlugins: [...s.syncedCommunityPlugins],
          username: s.username,
          watchOnChangeEnabled: s.watchOnChangeEnabled,
          maxRequestSizeMB: s.maxRequestSizeMB,
        };
      };

      // The texts of the settings search results (the list that replaces the tab list while a search is active).
      const searchResults = (a: AppHandle): string[] => {
        const list = getInternals(a).setting.searchResultsEl;
        if (!list) return [];
        return Array.from(list.querySelectorAll<HTMLElement>('.setting-search-result-item')).map((e) =>
          (e.textContent ?? '').trim(),
        );
      };

      // The shared clean-up, in this order: close every modal except the settings dialog, empty the search, remove the
      // probe folder, put the stored settings back, rebuild the tab (so the next test does not see stale rows), close.
      const cleanUp = async (a: AppHandle, original: StoredSettings, probeDir?: string): Promise<void> => {
        const setting = getInternals(a).setting;
        const tab = findTab(a);
        const doc = tab ? tab.containerEl.ownerDocument : document;
        doc
          .querySelectorAll<HTMLElement>('.modal-container .modal:not(.mod-settings) .modal-close-button')
          .forEach((b) => b.click());
        setting.searchComponent?.setValue('');
        setting.refreshSearch();
        if (probeDir !== undefined && (await a.vault.adapter.exists(probeDir))) {
          await a.vault.adapter.rmdir(probeDir, true);
        }
        const plugin = getPlugin(a);
        Object.assign(plugin.settings, structuredClone(original));
        await plugin.saveSettings();
        (doc.activeElement as HTMLElement | null)?.blur();
        tab?.update();
        setting.close();
      };

      const probe: RowSetProbe = {
        wait,
        waitFor,
        openTab,
        identity,
        isShown,
        configGroupRows,
        allRowIdentities,
        expectedRows,
        rowsMatch,
        toggleLabel,
        clickMaster,
        scroller,
        insideScroller,
        isEnabledToggle,
        arrange,
        switchAndObserve,
        getPlugin,
        findTab,
        captureSettings,
        searchResults,
        cleanUp,
      };
      (window as unknown as { __ncsRowSetProbe?: RowSetProbe }).__ncsRowSetProbe = probe;
    },
    PLUGIN_ID,
    WARNING_PREFIX,
    CATEGORY_ROWS,
  );
}

async function removeProbe(): Promise<void> {
  await browser.executeObsidian(() => {
    delete (window as unknown as { __ncsRowSetProbe?: unknown }).__ncsRowSetProbe;
  });
}

// ---- The tests. Each `it` prepares, presses, observes and cleans up inside ONE executeObsidian call and returns what it
// ---- saw; the assertions run here on that observation. A failure names the Obsidian version and the rows that were seen.

interface LabeledObservation {
  label: string;
  focus: boolean;
  to: boolean;
  plugins: string[];
  obs: SwitchObservation;
}

// The first thing that is wrong with one press, in the order that tells the cause: a press that took the other branch,
// then a value that did not change, then rows that did not change after it did, then the screen, then the kept values.
function firstProblem(c: LabeledObservation): string | null {
  const o = c.obs;
  const where = `[${c.label}] (Obsidian ${o.apiVersion}) rows=${JSON.stringify(o.actualRows)} expected=${JSON.stringify(o.expectedRows)}`;
  if (o.focusedAtClick !== c.focus) return `${where}: the press took the other branch (focusedAtClick=${o.focusedAtClick})`;
  if (!o.storedFlipped) return `${where}: syncConfigFolder did not become ${c.to} within 1 s`;
  if (!o.rowsAppeared) {
    return `${where}: the value changed but the rows did not follow within ${o.rowsElapsedMs} ms (screen rows: ${JSON.stringify(o.screenRows)})`;
  }
  if (!o.insideScroller) {
    return `${where}: the toggle row left the visible area (scrollTop ${o.scrollTopBefore} -> ${o.scrollTopAfter})`;
  }
  if (o.configSync.bookmarks !== false || o.configSync.others !== true) {
    return `${where}: configSync changed to ${JSON.stringify(o.configSync)}`;
  }
  if (JSON.stringify(o.syncedCommunityPlugins) !== JSON.stringify(c.plugins)) {
    return `${where}: syncedCommunityPlugins changed to ${JSON.stringify(o.syncedCommunityPlugins)}`;
  }
  if (c.to && (o.bookmarksEnabled !== false || o.othersEnabled !== true)) {
    return `${where}: the category toggles show bookmarks=${o.bookmarksEnabled} others=${o.othersEnabled}`;
  }
  return null;
}

function problemsOf(observations: LabeledObservation[]): string[] {
  return observations.map((c) => firstProblem(c)).filter((p): p is string => p !== null);
}

// Both directions press the toggle with and without focus inside its row, with and without a synced plugin row.
async function runSwitchMatrix(startOn: boolean): Promise<LabeledObservation[]> {
  return browser.executeObsidian(
    async ({ app }, probeId: string, from: boolean) => {
      const probe = (window as unknown as { __ncsRowSetProbe: RowSetProbe }).__ncsRowSetProbe;
      const original = probe.captureSettings(app);
      const combos: string[][] = [[], [probeId]];
      const out: LabeledObservation[] = [];
      try {
        for (const plugins of combos) {
          for (const focus of [false, true]) {
            await probe.arrange(app, from, plugins);
            const to = !from;
            const obs = await probe.switchAndObserve(app, to, plugins, focus);
            const label = `master ${from ? 'ON' : 'OFF'} -> ${to ? 'ON' : 'OFF'}, plugins=${JSON.stringify(plugins)}, focus=${focus}`;
            out.push({ label, focus, to, plugins, obs });
          }
        }
      } finally {
        await probe.cleanUp(app, original);
      }
      return out;
    },
    PROBE_ID,
    startOn,
  );
}

interface ReopenObservation {
  apiVersion: string;
  onStored: boolean;
  onMatched: boolean;
  onRows: string[];
  expectedOn: string[];
  offStored: boolean;
  offMatched: boolean;
  offRows: string[];
  expectedOff: string[];
}

interface DoublePressObservation {
  label: string;
  apiVersion: string;
  stored: boolean;
  matched: boolean;
  stillMatched: boolean;
  actualRows: string[];
  expectedRows: string[];
}

describe('[SPEC:DSD-11] the Sync config folder toggle adds and removes its rows on the same screen', function () {
  before(async function () {
    if (!ui.ok) this.skip();
    await installProbe();
  });
  after(async function () {
    if (ui.ok) await removeProbe();
  });

  it('shows the rows on the same screen when the master is switched ON', async function () {
    if (!ui.ok) this.skip();
    const observations = await runSwitchMatrix(false);
    expect(observations.length).toBe(4);
    expect(problemsOf(observations)).toEqual([]);
  });

  it('removes the rows on the same screen when the master is switched OFF', async function () {
    if (!ui.ok) this.skip();
    const observations = await runSwitchMatrix(true);
    expect(observations.length).toBe(4);
    expect(problemsOf(observations)).toEqual([]);
  });

  it('shows the stored state after the settings are reopened', async function () {
    if (!ui.ok) this.skip();
    const r: ReopenObservation = await browser.executeObsidian(async ({ app, obsidian }, probeId: string) => {
      const probe = (window as unknown as { __ncsRowSetProbe: RowSetProbe }).__ncsRowSetProbe;
      const setting = (app as unknown as AppInternals).setting;
      const plugins = [probeId];
      const original = probe.captureSettings(app);
      const rowsOf = (tab: SettingsTabLike): string[] => probe.configGroupRows(app, tab).map((row) => row.identity);
      try {
        const plugin = probe.getPlugin(app);
        const first = await probe.arrange(app, false, plugins);
        // Press ON, wait only for the stored value, then close and open the settings again.
        probe.clickMaster(app, first, false);
        const onStored = (await probe.waitFor(() => plugin.settings.syncConfigFolder === true, 1000)).ok;
        setting.close();
        await probe.wait(300);
        const reopenedOn = await probe.openTab(app);
        const expectedOn = probe.expectedRows(true, plugins);
        const onMatched = (await probe.waitFor(() => probe.rowsMatch(rowsOf(reopenedOn), expectedOn), 1000)).ok;
        const onRows = rowsOf(reopenedOn);
        // Press OFF on the reopened screen and do the same.
        probe.clickMaster(app, reopenedOn, false);
        const offStored = (await probe.waitFor(() => plugin.settings.syncConfigFolder === false, 1000)).ok;
        setting.close();
        await probe.wait(300);
        const reopenedOff = await probe.openTab(app);
        const expectedOff = probe.expectedRows(false, plugins);
        const offMatched = (await probe.waitFor(() => probe.rowsMatch(rowsOf(reopenedOff), expectedOff), 1000)).ok;
        const offRows = rowsOf(reopenedOff);
        return {
          apiVersion: String(obsidian.apiVersion),
          onStored,
          onMatched,
          onRows,
          expectedOn,
          offStored,
          offMatched,
          offRows,
          expectedOff,
        };
      } finally {
        await probe.cleanUp(app, original);
      }
    }, PROBE_ID);
    const where = `(Obsidian ${r.apiVersion})`;
    const problems: string[] = [];
    if (!r.onStored) problems.push(`${where}: the press that turned the master ON was not stored`);
    else if (!r.onMatched) {
      problems.push(`${where}: reopened after ON the rows are ${JSON.stringify(r.onRows)}, expected ${JSON.stringify(r.expectedOn)}`);
    }
    if (!r.offStored) problems.push(`${where}: the press that turned the master OFF was not stored`);
    else if (!r.offMatched) {
      problems.push(`${where}: reopened after OFF the rows are ${JSON.stringify(r.offRows)}, expected ${JSON.stringify(r.expectedOff)}`);
    }
    expect(problems).toEqual([]);
  });

  it('follows ten cycles and a rapid double click, ending in the state stored last', async function () {
    if (!ui.ok) this.skip();
    const r: { cycles: LabeledObservation[]; doubles: DoublePressObservation[] } = await browser.executeObsidian(
      async ({ app, obsidian }, probeId: string) => {
        const probe = (window as unknown as { __ncsRowSetProbe: RowSetProbe }).__ncsRowSetProbe;
        const apiVersion = String(obsidian.apiVersion);
        const plugins = [probeId];
        const original = probe.captureSettings(app);
        const cycles: LabeledObservation[] = [];
        const doubles: DoublePressObservation[] = [];
        try {
          const plugin = probe.getPlugin(app);
          await probe.arrange(app, false, plugins);
          // Ten round trips: ON, OFF, ON, ... with the focus alternating false, true on every press.
          for (let i = 0; i < 20; i++) {
            const to = i % 2 === 0;
            const focus = i % 2 === 1;
            const obs = await probe.switchAndObserve(app, to, plugins, focus);
            cycles.push({ label: `press ${i + 1}, to ${to ? 'ON' : 'OFF'}`, focus, to, plugins, obs });
          }
          // Two presses without waiting: the second one hits the same element, because nothing was re-rendered yet.
          const pressTwice = async (to: boolean): Promise<DoublePressObservation> => {
            const tab = probe.findTab(app);
            if (!tab) throw new Error(`pressTwice: the settings tab is not open (Obsidian ${apiVersion})`);
            const rowsNow = (): string[] => probe.configGroupRows(app, tab).map((row) => row.identity);
            probe.clickMaster(app, tab, false);
            probe.clickMaster(app, tab, false);
            const stored = await probe.waitFor(() => plugin.settings.syncConfigFolder === to, 1000);
            const expected = probe.expectedRows(to, plugins);
            const matched = await probe.waitFor(() => probe.rowsMatch(rowsNow(), expected), 1000);
            await probe.wait(300);
            return {
              label: `two quick presses, ending ${to ? 'ON' : 'OFF'}`,
              apiVersion,
              stored: stored.ok,
              matched: matched.ok,
              stillMatched: probe.rowsMatch(rowsNow(), expected),
              actualRows: rowsNow(),
              expectedRows: expected,
            };
          };
          // The cycles end OFF: two presses return to OFF. Then switch ON and do the same.
          doubles.push(await pressTwice(false));
          const toOn = await probe.switchAndObserve(app, true, plugins, false);
          cycles.push({ label: 'press before the ON double click', focus: false, to: true, plugins, obs: toOn });
          doubles.push(await pressTwice(true));
        } finally {
          await probe.cleanUp(app, original);
        }
        return { cycles, doubles };
      },
      PROBE_ID,
    );
    expect(r.cycles.length).toBe(21);
    expect(r.doubles.length).toBe(2);
    const problems = problemsOf(r.cycles);
    for (const d of r.doubles) {
      const where = `[${d.label}] (Obsidian ${d.apiVersion}) rows=${JSON.stringify(d.actualRows)} expected=${JSON.stringify(d.expectedRows)}`;
      if (!d.stored) problems.push(`${where}: the stored value did not end as the last press left it`);
      else if (!d.matched) problems.push(`${where}: the rows did not end as the stored value says within 1 s`);
      else if (!d.stillMatched) problems.push(`${where}: the rows matched at first and changed again within 300 ms`);
    }
    expect(problems).toEqual([]);
  });
});

interface PickerObservation {
  apiVersion: string;
  problem: string | null;
  stored: string[];
  rows: string[];
}

describe('[SPEC:DSD-12] a plugin chosen in the picker appears on the same screen', function () {
  before(async function () {
    if (!ui.ok) this.skip();
    await installProbe();
  });
  after(async function () {
    if (ui.ok) await removeProbe();
  });

  it('opens the picker from the row that the toggle just added and shows the chosen plugin without a reopen', async function () {
    if (!ui.ok) this.skip();
    const manifest = JSON.stringify({ id: PROBE_ID, name: PROBE_NAME, version: '1.0.0' });
    const r: PickerObservation = await browser.executeObsidian(
      async ({ app, obsidian }, probeId: string, probeName: string, manifestJson: string) => {
        const probe = (window as unknown as { __ncsRowSetProbe: RowSetProbe }).__ncsRowSetProbe;
        const apiVersion = String(obsidian.apiVersion);
        const original = probe.captureSettings(app);
        const dir = `${app.vault.configDir}/plugins/${probeId}`;
        const rowsOf = (tab: SettingsTabLike): string[] => probe.configGroupRows(app, tab).map((row) => row.identity);
        // The settings dialog can live in a popout window, so look in the tab's own document, not `document`.
        const lastModal = (tab: SettingsTabLike): HTMLElement | undefined => {
          const found = Array.from(tab.containerEl.ownerDocument.querySelectorAll<HTMLElement>('.modal-container .modal'));
          return found[found.length - 1];
        };
        const modalNames = (tab: SettingsTabLike): string[] =>
          Array.from(lastModal(tab)?.querySelectorAll<HTMLElement>('.setting-item-name') ?? []).map((e) => e.textContent ?? '');
        const button = (tab: SettingsTabLike, text: string): HTMLButtonElement | undefined =>
          Array.from(lastModal(tab)?.querySelectorAll<HTMLButtonElement>('button') ?? []).find(
            (b) => (b.textContent ?? '').trim() === text,
          );
        const failed = (message: string, stored: string[], rows: string[]): PickerObservation => ({
          apiVersion,
          problem: `(Obsidian ${apiVersion}) ${message}`,
          stored,
          rows,
        });
        try {
          const plugin = probe.getPlugin(app);
          await app.vault.adapter.mkdir(dir);
          await app.vault.adapter.write(`${dir}/manifest.json`, manifestJson);
          const tab = await probe.arrange(app, false, []);

          // 1. Press the toggle and wait for the picker entry, without rebuilding the tab.
          probe.clickMaster(app, tab, false);
          const entry = await probe.waitFor(
            () => probe.configGroupRows(app, tab).some((row) => row.identity === 'Choose plugins…'),
            1000,
          );
          if (!entry.ok) return failed('the "Choose plugins…" row did not appear within 1 s of the press', [], rowsOf(tab));

          // 2. Open the picker from that row.
          probe.configGroupRows(app, tab).find((row) => row.identity === 'Choose plugins…')?.el.click();
          const candidate = `${probeName} (${probeId}) v1.0.0`;
          const listed = await probe.waitFor(() => {
            const names = modalNames(tab);
            return names.includes('Choose community plugins to sync') && names.includes(candidate);
          }, 10000, 100);
          if (!listed.ok) return failed(`the picker did not list "${candidate}": ${JSON.stringify(modalNames(tab))}`, [], rowsOf(tab));

          // 3. Tick the candidate and Apply.
          const candidateRow = Array.from(lastModal(tab)?.querySelectorAll<HTMLElement>('.setting-item') ?? []).find(
            (el) => probe.identity(el) === candidate,
          );
          const tick = candidateRow ? probe.toggleLabel(candidateRow) : null;
          if (!tick) return failed(`the candidate row "${candidate}" has no toggle`, [], rowsOf(tab));
          tick.click();
          const apply = button(tab, 'Apply');
          if (!apply) return failed('the picker has no Apply button', [], rowsOf(tab));
          apply.click();

          // 4. Confirm the two warnings, each of which is a modal of its own.
          const risk = await probe.waitFor(() => button(tab, 'I understand the risk') !== undefined, 5000, 100);
          if (risk.ok) button(tab, 'I understand the risk')?.click();
          const sync = await probe.waitFor(() => button(tab, 'Sync these plugins') !== undefined, 5000, 100);
          if (sync.ok) button(tab, 'Sync these plugins')?.click();

          // 5. The stored list and the rows follow on the same screen.
          const expected = probe.expectedRows(true, [probeId]);
          const done = await probe.waitFor(
            () => plugin.settings.syncedCommunityPlugins.includes(probeId) && probe.rowsMatch(rowsOf(tab), expected),
            2000,
          );
          const stored = [...plugin.settings.syncedCommunityPlugins];
          if (!done.ok) {
            return failed(
              `after Apply and the two confirmations the rows are ${JSON.stringify(rowsOf(tab))}, expected ${JSON.stringify(expected)} (risk button seen: ${risk.ok}, sync button seen: ${sync.ok})`,
              stored,
              rowsOf(tab),
            );
          }
          return { apiVersion, problem: null, stored, rows: rowsOf(tab) };
        } finally {
          await probe.cleanUp(app, original, dir);
        }
      },
      PROBE_ID,
      PROBE_NAME,
      manifest,
    );
    expect(r.problem).toBeNull();
    expect(r.stored).toContain(PROBE_ID);
  });
});

interface SearchObservation {
  apiVersion: string;
  precondition: string | null;
  onOk: boolean;
  onValue: string;
  onResults: string[];
  offOk: boolean;
  offValue: string;
  offResults: string[];
}

describe('[SPEC:DSD-13] the search results follow the toggle while a search is active', function () {
  before(async function () {
    if (!ui.ok) this.skip();
    await installProbe();
  });
  after(async function () {
    if (ui.ok) await removeProbe();
  });

  it('adds and removes "Choose plugins…" in the results and keeps the search text', async function () {
    if (!ui.ok) this.skip();
    const r: SearchObservation = await browser.executeObsidian(async ({ app, obsidian }) => {
      const probe = (window as unknown as { __ncsRowSetProbe: RowSetProbe }).__ncsRowSetProbe;
      const apiVersion = String(obsidian.apiVersion);
      const setting = (app as unknown as AppInternals).setting;
      const original = probe.captureSettings(app);
      const QUERY = 'Choose plugins';
      const hasEntry = (): boolean => probe.searchResults(app).some((t) => t.includes('Choose plugins…'));
      const valueKept = (): boolean => setting.searchComponent?.getValue() === QUERY;
      try {
        const tab = await probe.arrange(app, false, []);
        setting.searchComponent?.setValue(QUERY);
        setting.refreshSearch();
        await probe.wait(300);

        // 1. Precondition: the toggle is reachable and the entry is not in the results yet.
        const masterRow = probe.configGroupRows(app, tab).find((row) => row.identity === 'Sync config folder');
        let precondition: string | null = null;
        if (!setting.searchComponent) precondition = 'the settings search box was not found';
        else if (!masterRow || !probe.toggleLabel(masterRow.el)) precondition = 'the toggle row was not found while searching';
        else if (hasEntry()) precondition = `the results already hold the entry: ${JSON.stringify(probe.searchResults(app))}`;
        if (precondition !== null) {
          return {
            apiVersion,
            precondition,
            onOk: false,
            onValue: '',
            onResults: [],
            offOk: false,
            offValue: '',
            offResults: [],
          };
        }

        // 2. Press ON: the text stays and the entry appears.
        probe.clickMaster(app, tab, false);
        const on = await probe.waitFor(() => valueKept() && hasEntry(), 1000);
        const onValue = setting.searchComponent?.getValue() ?? '';
        const onResults = probe.searchResults(app);

        // 3. Press OFF: the text stays and the entry goes.
        probe.clickMaster(app, tab, false);
        const off = await probe.waitFor(() => valueKept() && !hasEntry(), 1000);
        const offValue = setting.searchComponent?.getValue() ?? '';
        const offResults = probe.searchResults(app);
        return { apiVersion, precondition, onOk: on.ok, onValue, onResults, offOk: off.ok, offValue, offResults };
      } finally {
        await probe.cleanUp(app, original);
      }
    });
    const where = `(Obsidian ${r.apiVersion})`;
    const problems: string[] = [];
    if (r.precondition !== null) problems.push(`${where}: ${r.precondition}`);
    else {
      if (!r.onOk) {
        problems.push(`${where}: after ON, search text=${JSON.stringify(r.onValue)}, results=${JSON.stringify(r.onResults)}; expected the text kept and "Choose plugins…" listed`);
      }
      if (!r.offOk) {
        problems.push(`${where}: after OFF, search text=${JSON.stringify(r.offValue)}, results=${JSON.stringify(r.offResults)}; expected the text kept and "Choose plugins…" gone`);
      }
    }
    expect(problems).toEqual([]);
  });
});

interface UntouchedStep {
  step: string;
  stored: boolean;
  rowsSame: boolean;
  pendingKept: boolean;
  focusKept: boolean | null;
  valueKept: boolean | null;
  rows: string[];
}

interface UntouchedObservation {
  apiVersion: string;
  precondition: string | null;
  before: string[];
  steps: UntouchedStep[];
}

describe('[SPEC:DSD-14] controls that do not change the row set leave the screen alone', function () {
  before(async function () {
    if (!ui.ok) this.skip();
    await installProbe();
  });
  after(async function () {
    if (ui.ok) await removeProbe();
  });

  it('keeps the rows, the focus and an unsent excluded-folder entry through a text, a toggle and a slider change', async function () {
    if (!ui.ok) this.skip();
    const r: UntouchedObservation = await browser.executeObsidian(async ({ app, obsidian }) => {
      const probe = (window as unknown as { __ncsRowSetProbe: RowSetProbe }).__ncsRowSetProbe;
      const apiVersion = String(obsidian.apiVersion);
      const original = probe.captureSettings(app);
      const PENDING = 'b2-pending-folder';
      const steps: UntouchedStep[] = [];
      let tab: SettingsTabLike | undefined;
      const findRow = (name: string): HTMLElement | undefined =>
        tab
          ? Array.from(tab.containerEl.querySelectorAll<HTMLElement>('.setting-item')).find(
              (el) => probe.isShown(el) && probe.identity(el) === name,
            )
          : undefined;
      const pendingInput = (): HTMLInputElement | null => findRow('Add excluded folder')?.querySelector('input') ?? null;
      try {
        const plugin = probe.getPlugin(app);
        tab = await probe.arrange(app, true, []);
        const doc = tab.containerEl.ownerDocument;
        const before = probe.allRowIdentities(tab);
        const pending = pendingInput();
        if (!pending) {
          return { apiVersion, precondition: 'the "Add excluded folder" row has no input', before, steps };
        }
        // This row is imperative: a rebuild of the row would empty its input, so it detects a rebuild that keeps the focus.
        pending.value = PENDING;
        const observe = (step: string, stored: boolean, focus: boolean | null, value: boolean | null): UntouchedStep => {
          const rows = tab ? probe.allRowIdentities(tab) : [];
          return {
            step,
            stored,
            rowsSame: JSON.stringify(rows) === JSON.stringify(before),
            pendingKept: pendingInput()?.value === PENDING,
            focusKept: focus,
            valueKept: value,
            rows,
          };
        };

        // 1. A text input: type into Username.
        const userInput = findRow('Username')?.querySelector('input');
        if (!userInput) return { apiVersion, precondition: 'the Username row has no input', before, steps };
        const typed = `${original.username}x`;
        userInput.focus();
        userInput.value = typed;
        userInput.dispatchEvent(new Event('input', { bubbles: true }));
        const userStored = await probe.waitFor(() => plugin.settings.username === typed, 1000);
        await probe.wait(300);
        steps.push(observe('Username text input', userStored.ok, doc.activeElement === userInput, userInput.value === typed));

        // 2. Another toggle: Sync on file change.
        (doc.activeElement as HTMLElement | null)?.blur();
        const watchRow = findRow('Sync on file change');
        const watchLabel = watchRow ? probe.toggleLabel(watchRow) : null;
        if (!watchLabel) return { apiVersion, precondition: 'the Sync on file change row has no toggle', before, steps };
        const flipped = !original.watchOnChangeEnabled;
        watchLabel.click();
        const watchStored = await probe.waitFor(() => plugin.settings.watchOnChangeEnabled === flipped, 1000);
        await probe.wait(300);
        steps.push(observe('Sync on file change toggle', watchStored.ok, null, null));

        // 3. The slider's numeric input: it commits on `change` and does not go through setControlValue.
        const numberInput = findRow('Maximum request size (MB)')?.querySelector<HTMLInputElement>('input.ncs-slider-num');
        if (!numberInput) return { apiVersion, precondition: 'the Maximum request size row has no numeric input', before, steps };
        const next = original.maxRequestSizeMB === 0 ? 16 : 0;
        numberInput.value = String(next);
        numberInput.dispatchEvent(new Event('change', { bubbles: true }));
        const sizeStored = await probe.waitFor(() => plugin.settings.maxRequestSizeMB === next, 1000);
        await probe.wait(300);
        steps.push(observe('Maximum request size numeric input', sizeStored.ok, null, null));
        return { apiVersion, precondition: null, before, steps };
      } finally {
        const leftover = pendingInput();
        if (leftover) leftover.value = '';
        await probe.cleanUp(app, original);
      }
    });
    const where = `(Obsidian ${r.apiVersion})`;
    const problems: string[] = [];
    if (r.precondition !== null) problems.push(`${where}: ${r.precondition}`);
    expect(r.steps.length).toBe(r.precondition === null ? 3 : r.steps.length);
    for (const s of r.steps) {
      const at = `${where} [${s.step}]`;
      if (!s.stored) problems.push(`${at}: the value never reached the stored settings`);
      if (!s.rowsSame) problems.push(`${at}: the rows changed: ${JSON.stringify(s.rows)} instead of ${JSON.stringify(r.before)}`);
      if (!s.pendingKept) problems.push(`${at}: the unsent "Add excluded folder" entry was lost, so the rows were rebuilt`);
      if (s.focusKept === false) problems.push(`${at}: the input lost the focus`);
      if (s.valueKept === false) problems.push(`${at}: the input lost the typed text`);
    }
    expect(problems).toEqual([]);
  });
});
