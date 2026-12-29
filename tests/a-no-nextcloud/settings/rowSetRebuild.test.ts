// [SPEC:DSD-9] [SPEC:DSD-10] Rebuilding the settings tab when a control changes the row set.
// Obsidian only calls refreshDomState() after a control change, so rows that appear or disappear need an explicit update().
import type {
  App,
  SettingControl,
  SettingDefinitionGroup,
  SettingDefinitionItem,
  SettingGroupItem,
} from 'obsidian';
import { describe, it, expect, afterEach, doubles } from '../../testkit';
import { Platform } from '../support/obsidian';
import { NextcloudSyncSettingTab } from '../../../src/settings/SettingTab';
import { ROW_SET_CONTROL_KEYS } from '../../../src/settings/settingDefinitions';
import { DEFAULT_SETTINGS, type DavSyncSettings } from '../../../src/types';

type ControlRow = Extract<SettingGroupItem, { control: SettingControl }>;

function makeTab(settings: DavSyncSettings) {
  const plugin = {
    settings,
    saveSettings: doubles.fn(async (): Promise<void> => {}),
    applyAutoSyncInterval: doubles.fn<void, []>(),
  };
  const app = { vault: { configDir: '.obsidian', getName: () => 'TestVault' } } as unknown as App;
  const tab = new NextcloudSyncSettingTab(app, plugin as never);
  const update = doubles.fn<void, []>();
  tab.update = update;
  return { tab, plugin, update };
}

// Four settings that differ in the two inputs that decide which rows exist (docs/spec.md §15).
const BASES: DavSyncSettings[] = [false, true].flatMap((syncConfigFolder) =>
  [[], ['probe-a']].map((syncedCommunityPlugins) => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.syncConfigFolder = syncConfigFolder;
    settings.syncedCommunityPlugins = syncedCommunityPlugins;
    return settings;
  }),
);

function isGroup(item: SettingDefinitionItem): item is SettingDefinitionGroup {
  return 'type' in item && (item.type === 'group' || item.type === 'list');
}

function isControlRow(item: SettingGroupItem): item is ControlRow {
  return 'control' in item && item.control !== undefined;
}

// Mirrors the key Obsidian matches rows by when it re-renders: ctrl:<key> for control rows, name:<name> otherwise.
function rowKey(item: SettingGroupItem, index: number): string {
  if (isControlRow(item)) return `ctrl:${item.control.key}`;
  if (item.name) return `name:${item.name}`;
  return `item#${index}`;
}

function rowStructure(defs: SettingDefinitionItem[]): string {
  const lines: string[] = [];
  defs.forEach((top, i) => {
    if (!isGroup(top)) {
      lines.push(`top:${rowKey(top, i)}`);
      return;
    }
    lines.push(top.heading ? `group:${top.heading}` : `group#${i}`);
    (top.items ?? []).forEach((item, j) => lines.push(rowKey(item, j)));
  });
  return lines.join('\n');
}

function controlRows(defs: SettingDefinitionItem[]): ControlRow[] {
  return defs.filter(isGroup).flatMap((group) => (group.items ?? []).filter(isControlRow));
}

function candidateValues(control: SettingControl): unknown[] {
  switch (control.type) {
    case 'toggle':
      return [false, true];
    case 'dropdown':
      return Object.keys(control.options);
    case 'text':
    case 'textarea':
      return ['', 'probe'];
    case 'number':
      return [control.min ?? -1, control.max ?? 1, 0];
    default:
      throw new Error(`no candidate values for control type ${control.type}; extend rowSetRebuild.test.ts`);
  }
}

// Same key-path resolution as NextcloudSyncSettingTab.setControlValue.
function setPath(settings: DavSyncSettings, key: string, value: unknown): void {
  const path = key.split('.');
  const last = path.pop();
  if (last === undefined) throw new Error('empty control key');
  const target = path.reduce<Record<string, unknown>>(
    (obj, seg) => obj[seg] as Record<string, unknown>,
    settings as unknown as Record<string, unknown>,
  );
  target[last] = value;
}

// Config-category keys (configSync.*) exist only while the master toggle is on, so every base is scanned.
function allControls(): Map<string, SettingControl> {
  const controls = new Map<string, SettingControl>();
  for (const base of BASES) {
    const { tab } = makeTab(structuredClone(base));
    for (const row of controlRows(tab.getSettingDefinitions())) controls.set(row.control.key, row.control);
  }
  return controls;
}

function allControlKeys(): Set<string> {
  return new Set(allControls().keys());
}

function distinctStructures(base: DavSyncSettings, control: SettingControl): Set<string> {
  const structures = new Set<string>();
  for (const value of candidateValues(control)) {
    const settings = structuredClone(base);
    setPath(settings, control.key, value);
    structures.add(rowStructure(makeTab(settings).tab.getSettingDefinitions()));
  }
  return structures;
}

function firstOf(order: readonly number[]): number {
  const value = order[0];
  if (value === undefined) throw new Error('no call was recorded');
  return value;
}

function lastOf(order: readonly number[]): number {
  const value = order[order.length - 1];
  if (value === undefined) throw new Error('no call was recorded');
  return value;
}

describe('[SPEC:DSD-9] the row-set keys are declared exactly where the definitions depend on a control value', () => {
  it('derives the row-set keys from the definitions and finds exactly ROW_SET_CONTROL_KEYS', () => {
    const derived = new Set<string>();
    for (const base of BASES) {
      const defs = makeTab(structuredClone(base)).tab.getSettingDefinitions();
      for (const { control } of controlRows(defs)) {
        if (distinctStructures(base, control).size >= 2) derived.add(control.key);
      }
    }
    expect([...derived].sort()).toEqual([...ROW_SET_CONTROL_KEYS].sort());
  });

  it('enumerates the config-category keys, which exist only while the master is on', () => {
    const keys = allControlKeys();
    expect(keys.has('configSync.bookmarks')).toBe(true);
    expect(keys.has('configSync.others')).toBe(true);
  });
});

describe('[SPEC:DSD-10] setControlValue rebuilds the tab after the save, and only for row-set keys', () => {
  afterEach(() => {
    Platform.isMobile = false;
  });

  it.each([false, true])('rebuilds once, after the save, for each row-set key (isMobile=%s)', async (isMobile) => {
    Platform.isMobile = isMobile;
    const controls = allControls();
    expect(ROW_SET_CONTROL_KEYS.length).toBeGreaterThan(0);
    for (const key of ROW_SET_CONTROL_KEYS) {
      const control = controls.get(key);
      if (control === undefined) throw new Error(`no control row for the row-set key ${key}`);
      for (const value of candidateValues(control)) {
        const { tab, plugin, update } = makeTab(structuredClone(DEFAULT_SETTINGS));
        await tab.setControlValue(key, value);
        expect(tab.getControlValue(key)).toBe(value);
        // Switching the master changes that one stored value and nothing else.
        const expected = structuredClone(DEFAULT_SETTINGS);
        setPath(expected, key, value);
        expect(plugin.settings).toEqual(expected);
        expect(plugin.saveSettings).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledTimes(1);
        expect(firstOf(plugin.saveSettings.mock.invocationCallOrder)).toBeLessThan(
          firstOf(update.mock.invocationCallOrder),
        );
      }
    }
  });

  it('never rebuilds for any other control key', async () => {
    const rowSetKeys: readonly string[] = ROW_SET_CONTROL_KEYS;
    const controls = allControls();
    const otherKeys = [...controls.keys()].filter((key) => !rowSetKeys.includes(key));
    expect(otherKeys.length).toBeGreaterThan(0);
    for (const key of otherKeys) {
      const control = controls.get(key);
      if (control === undefined) throw new Error(`no control row for ${key}`);
      for (const value of candidateValues(control)) {
        const { tab, plugin, update } = makeTab(structuredClone(DEFAULT_SETTINGS));
        await tab.setControlValue(key, value);
        expect(update).toHaveBeenCalledTimes(0);
        expect(plugin.saveSettings).toHaveBeenCalledTimes(1);
      }
    }
  });

  it('propagates a failed save without rebuilding', async () => {
    const { tab, plugin, update } = makeTab(structuredClone(DEFAULT_SETTINGS));
    plugin.saveSettings = doubles.fn(async (): Promise<void> => {
      throw new Error('save failed');
    });
    await expect(tab.setControlValue('syncConfigFolder', true)).rejects.toThrow('save failed');
    expect(update).toHaveBeenCalledTimes(0);
  });

  it('rebuilds once per call when the master is switched twice without waiting', async () => {
    const { tab, plugin, update } = makeTab(structuredClone(DEFAULT_SETTINGS));
    const first = tab.setControlValue('syncConfigFolder', true);
    const second = tab.setControlValue('syncConfigFolder', false);
    await Promise.all([first, second]);
    expect(update).toHaveBeenCalledTimes(2);
    expect(plugin.settings.syncConfigFolder).toBe(false);
    expect(lastOf(update.mock.invocationCallOrder)).toBeGreaterThan(lastOf(plugin.saveSettings.mock.invocationCallOrder));
  });
});
