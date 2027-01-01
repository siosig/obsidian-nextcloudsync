// Layer B — full SyncEngine against a live Nextcloud: folders that Obsidian keeps out of its vault index (any path with a
// dot-prefixed segment) are judged by the disk, not by the index. A tree of them that exists on both sides survives
// repeated syncs without a deletion or a safety stop, and a local-only empty one is created on the server and then left
// alone (docs/spec.md §8a.1). The FakeVault follows Obsidian's rule, so a sync that trusted the index alone would read
// every such folder as "deleted locally" and remove it from the server.
import { it, expect, beforeEach, afterEach } from '../../testkit';
import { describeLive } from '../support/env';
import { setupWorkspace } from '../support/workspace';
import { cleanupWorkspace, IsolatedWorkspace } from '../support/isolation';
import { NextcloudClient } from '../../../src/network/NextcloudClient';
import { Device, makeDevice } from '../support/engineDevice';
import { FakeVault } from '../support/fakeVault';
import { recordRequests } from '../support/requestRecorder';

const BREAKER_PATH = '(dir mass-delete breaker)';
const SYNC_ROUNDS = 3;
const EMPTY_DOT_FOLDER = '.archive/empty';

// One note in every folder of the tree; `.archive/x/.y` is a dot folder below a dot folder.
const TREE_FILES: Readonly<Record<string, string>> = {
  '.archive/top.md': 'top',
  '.archive/skills/s.md': 'skills',
  '.archive/skills/a/a.md': 'alpha',
  '.archive/x/x.md': 'ex',
  '.archive/x/.y/y.md': 'why',
};
const TREE_FOLDERS: readonly string[] = ['.archive', '.archive/skills', '.archive/skills/a', '.archive/x', '.archive/x/.y'];

const stripSlash = (p: string): string => p.replace(/\/+$/, '');

function expectNoSafetyStop(device: Device): void {
  const summary = device.engine.getLastSessionSummary();
  if (!summary) throw new Error('the sync left no session summary');
  expect(summary.errors.map((e) => e.path)).not.toContain(BREAKER_PATH);
  // Compared as a list first so a failure prints the messages, not only a count.
  expect(summary.errors.map((e) => `${e.path}: ${e.message}`)).toEqual([]);
  expect(summary.errorCount).toBe(0);
}

// The tree is still on the disk, byte for byte, and nothing of it went to the trash.
function expectTreeOnDisk(vault: FakeVault): void {
  for (const folder of TREE_FOLDERS) {
    expect(vault.folderExists(folder)).toBe(true);
    expect(vault.isTrashed(folder)).toBe(false);
  }
  for (const [path, body] of Object.entries(TREE_FILES)) {
    expect(vault.readLocal(path)).toBe(body);
    expect(vault.isTrashed(path)).toBe(false);
  }
}

describeLive('Layer B — dot folders outside the vault index through the engine', (getEnv) => {
  let ws: IsolatedWorkspace;
  let baseClient: NextcloudClient;

  // A fresh remote folder per test: each scenario starts from an empty server.
  beforeEach(async () => {
    const s = await setupWorkspace(getEnv());
    ws = s.ws;
    baseClient = s.client;
  });

  afterEach(async () => {
    if (baseClient && ws) await cleanupWorkspace(baseClient, ws);
  });

  // What the server really holds, read with PROPFIND; never what the engine believes.
  const serverFolders = async (): Promise<string[]> =>
    (await baseClient.getDirectories('')).map((d) => stripSlash(d.path)).filter((p) => p !== '').sort();
  const serverFiles = async (): Promise<string[]> => (await baseClient.getFiles('')).map((f) => f.path).sort();

  // A device whose vault holds the tree and a note outside it, synced once: the tree now exists on the disk, on the
  // server and in State, which is the state the repeated syncs below start from.
  async function deviceWithConvergedTree(deviceId: string): Promise<Device> {
    const device = makeDevice(getEnv(), ws.remoteBase, deviceId);
    device.vault.seedLocal('keep.md', 'survivor');
    for (const [path, body] of Object.entries(TREE_FILES)) device.vault.seedLocal(path, body);
    await device.sync();
    expectNoSafetyStop(device);
    return device;
  }

  it('[SPEC:LDE-B1-1]: a tree of dot folders on both sides survives three syncs in a row with no deletion and no safety stop', async () => {
    const a = await deviceWithConvergedTree('deviceA-dd1');
    expectTreeOnDisk(a.vault);

    const foldersBefore = await serverFolders();
    const filesBefore = await serverFiles();
    expect(foldersBefore).toEqual(expect.arrayContaining([...TREE_FOLDERS]));
    expect(filesBefore).toEqual(expect.arrayContaining(['keep.md', ...Object.keys(TREE_FILES)]));

    for (let round = 1; round <= SYNC_ROUNDS; round++) {
      await a.sync();

      expectNoSafetyStop(a);
      // The round is part of the compared value so a failure says which sync broke the server.
      expect({ round, folders: await serverFolders() }).toEqual({ round, folders: foldersBefore });
      expect({ round, files: await serverFiles() }).toEqual({ round, files: filesBefore });
      expectTreeOnDisk(a.vault);
    }
  });

  it('[SPEC:LDE-B1-1]: a local-only empty dot folder is created on the server by the first sync and left alone by the next', async () => {
    const a = await deviceWithConvergedTree('deviceA-dd2');
    const foldersBefore = await serverFolders();
    const filesBefore = await serverFiles();
    expect(foldersBefore).not.toContain(EMPTY_DOT_FOLDER);

    a.vault.seedFolder(EMPTY_DOT_FOLDER); // a deliberately empty folder that only the disk knows
    await a.sync();

    expectNoSafetyStop(a);
    // The collection exists on the server: it was NOT dropped for holding no file or for being outside the index.
    expect(await baseClient.remoteExists(EMPTY_DOT_FOLDER)).toBe(true);
    expect(await serverFolders()).toEqual([...foldersBefore, EMPTY_DOT_FOLDER].sort());
    expect(await serverFiles()).toEqual(filesBefore);
    expect(a.vault.folderExists(EMPTY_DOT_FOLDER)).toBe(true);
    expect(a.vault.isTrashed(EMPTY_DOT_FOLDER)).toBe(false);
    expectTreeOnDisk(a.vault);

    // The next sync has nothing to do for any folder: no collection is made, removed or moved.
    const second = recordRequests();
    try {
      await a.sync();
    } finally {
      second.restore();
    }
    const structural = second.requests.filter((r) => ['MKCOL', 'DELETE', 'MOVE'].includes(r.method));
    expect(structural.map((r) => `${r.method} ${r.url}`)).toEqual([]);

    expectNoSafetyStop(a);
    expect(await serverFolders()).toEqual([...foldersBefore, EMPTY_DOT_FOLDER].sort());
    expect(await serverFiles()).toEqual(filesBefore);
    expect(a.vault.folderExists(EMPTY_DOT_FOLDER)).toBe(true);
    expect(a.vault.isTrashed(EMPTY_DOT_FOLDER)).toBe(false);
    expectTreeOnDisk(a.vault);
  });
});
