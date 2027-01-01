// The plugin refuses to load on an Obsidian older than its minimum: it shows a notice and reads no settings.
import { describe, it, expect, doubles } from '../../testkit';
import NextcloudSyncPlugin from '../../../src/main';
import { Notice } from '../support/obsidian';

const LOAD_REACHED = new Error('loading went past the version check');

function pluginOn(appVersion: string | undefined) {
  Notice.instances.length = 0;
  const plugin = new NextcloudSyncPlugin({ appVersion } as never, {} as never);
  const loadSettings = doubles.spyOn(plugin, 'loadSettings').mockRejectedValue(LOAD_REACHED);
  return { plugin, loadSettings };
}

describe('Obsidian version check on load', () => {
  it.each(['1.12.9', '1', '0.15.0'])('stops loading on %s', async (version) => {
    const { plugin, loadSettings } = pluginOn(version);
    await plugin.onload();
    expect(loadSettings).not.toHaveBeenCalled();
    expect(Notice.instances.map((n) => n.message)).toEqual([
      `Nextcloud Sync requires Obsidian 1.13.0 or later. Current: ${version}`,
    ]);
  });

  it.each(['1.13.0', '1.13', '1.13.0.0', '1.13.1', '2.0.0', '', undefined])('keeps loading on %s', async (version) => {
    const { plugin, loadSettings } = pluginOn(version);
    await expect(plugin.onload()).rejects.toBe(LOAD_REACHED);
    expect(loadSettings).toHaveBeenCalled();
    expect(Notice.instances).toEqual([]);
  });
});
