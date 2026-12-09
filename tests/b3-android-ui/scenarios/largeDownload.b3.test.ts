// [SPEC:RQC-26] Files far above the request-size limit download on Android without killing the app
// (docs/spec.md §9.4b). With the mobile default request limit (20 MiB) and the file-size limit off, 28, 60 and
// 100 MiB files must arrive byte-identical while the Obsidian process stays alive; a second sync must then leave
// them alone. The device's heap growth limit is pinned to 256m because the failure being guarded against is an
// out-of-memory kill of the whole process, which depends on that limit.
//
// The bytes are checked with `sha256sum` on the device (support/largeFile.ts), never by reading the file back
// inside Obsidian, which would load all of it into the heap and break the measurement itself.
import { browser, expect } from '@wdio/globals';
import { requireAndroidEnv, requireEnvOrSkip } from '../support/env';
import { deviceSha256, heapGrowthLimit, obsidianAlive, putRandomFile } from '../support/largeFile';
import { pluginLogTail, seedConnection } from '../support/plugin';
import { RemoteProbe, davUrl } from '../support/webdav';

const env = requireAndroidEnv();
const stamp = `b3-large-dl-${process.pid}`;
const MiB = 1024 * 1024;

// Unmeasured on Android (a 1 MiB block round trip and the on-device append cost are unknown), so these are generous
// guesses: the 180 s mocha timeout of the wdio config is far too short for 100 MiB.
const TRANSFER_TEST_TIMEOUT_MS = 900_000;
const WAIT_TIMEOUT_MS = 600_000;
const WAIT_INTERVAL_MS = 5_000;

const SMALL_NOTE = `${stamp}-probe.md`;
const LARGE_FILES = [
  { name: `${stamp}-28MiB.bin`, bytes: 28 * MiB },
  { name: `${stamp}-60MiB.bin`, bytes: 60 * MiB },
  { name: `${stamp}-100MiB.bin`, bytes: 100 * MiB },
] as const;

interface SyncCounts {
  uploadedCount: number;
  downloadedCount: number;
}

// Starts a manual sync once no sync is running and returns the page time it started at. A "Sync now" issued while a
// sync runs is dropped ("sync: skipped — already running") and mobile has no timer that retries it: the automatic sync
// that seedConnection starts was still running when the first test issued its own. The check and the start run in one
// page turn, and runSyncNow sets the engine's running flag before its first await, so no other sync slips in between.
async function syncNowWhenIdle(): Promise<number> {
  let startedAt = 0;
  await browser.waitUntil(
    async () => {
      startedAt = (await browser.executeObsidian(({ app }) => {
        const plugin = (app as any).plugins.plugins['nextcloud-sync'];
        if (plugin.syncEngine.running) return 0;
        const now = Date.now();
        // Not awaited: a large download outlasts one script call, and the test watches it from outside.
        void plugin.runSyncNow();
        return now;
      })) as number;
      return startedAt > 0;
    },
    { timeout: WAIT_TIMEOUT_MS, interval: WAIT_INTERVAL_MS, timeoutMsg: 'a sync never ended, so "Sync now" never ran' },
  );
  return startedAt;
}

// The counts of the last sync if it has ended and started at or after `since` (page time), otherwise null.
async function syncEndedSince(since: number): Promise<SyncCounts | null> {
  return (await browser.executeObsidian(({ app }, from: number) => {
    const engine = (app as any).plugins.plugins['nextcloud-sync'].syncEngine;
    if (engine.running) return null;
    const summary = engine.getLastSessionSummary();
    if (!summary || summary.startedAt < from) return null;
    return { uploadedCount: summary.uploadedCount, downloadedCount: summary.downloadedCount };
  }, since)) as SyncCounts | null;
}

// Waits until `condition` holds or the process dies. Returns whether Obsidian was alive when the wait ended, so
// that a crash fails fast with a clear reason instead of after the full timeout.
async function waitWhileAlive(condition: () => Promise<boolean>, timeoutMsg: string): Promise<boolean> {
  let alive = true;
  try {
    await browser.waitUntil(
      async () => {
        if (!(await obsidianAlive())) {
          alive = false;
          return true;
        }
        return condition();
      },
      { timeout: WAIT_TIMEOUT_MS, interval: WAIT_INTERVAL_MS, timeoutMsg },
    );
  } catch (e) {
    // The plugin's own log explains why the file never arrived.
    throw new Error(`${(e as Error).message}\n--- plugin debug log ---\n${await pluginLogTail()}`);
  }
  return alive;
}

describe('[SPEC:RQC-26] b-3 — large files download on Android without ending the app', function () {
  // A `this.timeout()` inside a test body does not lift the wdio mocha timeout here, so the suite sets it: mocha
  // copies the suite timeout to every test and hook it creates after this line.
  this.timeout(TRANSFER_TEST_TIMEOUT_MS);

  let probe: RemoteProbe | undefined;
  let remoteBase = '';
  let auth = '';
  // Filled by each large-file test; the final test checks that a second sync leaves all of them untouched.
  const expectedSha = new Map<string, string>();
  const created: string[] = [];

  before(async function () {
    requireEnvOrSkip(this);
    const { NEXTCLOUD_SERVER_URL, NEXTCLOUD_USER, NEXTCLOUD_PASSWORD } = env.values;
    const vaultName = (await browser.executeObsidian(({ app }) => app.vault.getName())) as string;
    probe = await RemoteProbe.forCurrentVault();
    remoteBase = `${NEXTCLOUD_SERVER_URL.replace(/\/$/, '')}/${encodeURIComponent(vaultName)}/`;
    auth = `Basic ${Buffer.from(`${NEXTCLOUD_USER}:${NEXTCLOUD_PASSWORD}`).toString('base64')}`;
    await seedConnection(NEXTCLOUD_SERVER_URL, NEXTCLOUD_USER, NEXTCLOUD_PASSWORD);

    // No file-size limit, so the request-size limit (the mobile default, left untouched) is the only gate.
    await browser.executeObsidian(async ({ app }) => {
      const plugin = (app as any).plugins.plugins['nextcloud-sync'];
      if (!plugin) throw new Error('the nextcloud-sync plugin is not loaded');
      plugin.settings.maxFileSizeMB = 0;
      await plugin.saveSettings?.();
    });

    // A tiny note for the probe to pick as its candidate; it arrives with the first sync below.
    created.push(SMALL_NOTE);
    const put = await probe.put(SMALL_NOTE, 'x'.repeat(16));
    expect([201, 204]).toContain(put.status);
  });

  after(async function () {
    if (!probe) return;
    for (const name of created) await probe.removeQuietly(name);
  });

  it('[SPEC:RQC-26] the device heap growth limit is the 256m the scenario assumes', async function () {
    // A different limit means the premise is gone, so this fails instead of skipping.
    expect(await heapGrowthLimit()).toBe('256m');
  });

  for (const { name, bytes } of LARGE_FILES) {
    it(`[SPEC:RQC-26] a new ${bytes / MiB} MiB file arrives byte-identical and the app stays alive`, async function () {
      created.push(name);
      const sha = await putRandomFile(davUrl(remoteBase, name), auth, bytes);
      expectedSha.set(name, sha);

      const startedAt = await syncNowWhenIdle();

      const aliveWhileWaiting = await waitWhileAlive(
        async () => (await deviceSha256(name)) === sha,
        `"${name}" never arrived intact on the device`,
      );
      expect(aliveWhileWaiting).toBe(true);
      expect(await deviceSha256(name)).toBe(sha);
      expect(await obsidianAlive()).toBe(true);

      // The sync that delivered the file may still be finishing; the app must survive until it ends.
      const aliveAtEnd = await waitWhileAlive(
        async () => (await syncEndedSince(startedAt)) !== null,
        `the sync that delivered "${name}" never ended`,
      );
      expect(aliveAtEnd).toBe(true);
    });
  }

  it('[SPEC:RQC-26] a second sync changes nothing and the app survives the already-present oversize files', async function () {
    const startedAt = await syncNowWhenIdle();

    const alive = await waitWhileAlive(
      async () => (await syncEndedSince(startedAt)) !== null,
      'the second sync never ended',
    );
    expect(alive).toBe(true);

    // The counts the `sync: done up=<n> down=<n>` log line prints.
    expect(await syncEndedSince(startedAt)).toEqual({ uploadedCount: 0, downloadedCount: 0 });
    expect(await obsidianAlive()).toBe(true);

    for (const { name } of LARGE_FILES) {
      expect(expectedSha.get(name)).toBeDefined();
      expect(await deviceSha256(name)).toBe(expectedSha.get(name));
    }
  });
});
