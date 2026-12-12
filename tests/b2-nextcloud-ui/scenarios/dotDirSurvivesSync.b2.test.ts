// Folders outside the vault index in real Obsidian (docs/spec.md §8a.1): a path with a dot-prefixed segment never
// appears in app.vault, so a folder made through the adapter is invisible to the index. A sync that trusted the index
// alone would read such a folder, once tracked, as "deleted locally" and delete it from the server. Here the folder must
// be created on the server by the first sync and still be there, and on disk, after two more, with no sync error.
import { browser, expect } from '@wdio/globals';
import { requireUiEnv } from '../support/env';

const ui = requireUiEnv();
const PASSWORD_SECRET_ID = 'b2-dot-dir-secret';
const stamp = `${process.pid}-${Date.now()}`;
const ARCHIVE_DIR = '.archive';
const SKILLS_DIR = `${ARCHIVE_DIR}/skills`;
const RUN_DIR = `${SKILLS_DIR}/${stamp}`;
const LEAF_DIR = `${RUN_DIR}/a`;
// Every folder the first sync has to create on the server, shallowest first.
const CHAIN: string[] = [ARCHIVE_DIR, SKILLS_DIR, RUN_DIR, LEAF_DIR];

interface SyncOutcome {
  ran: boolean;
  errorCount: number;
  errors: string[];
}

interface FolderState {
  onDisk: boolean;
  indexed: boolean;
  remoteDirs: string[];
}

// Parents of the run folder that were already there before this scenario; the cleanup leaves them alone.
let preExisting: string[] = [];

// Points the plugin at the test server and turns watch mode off, so only the explicit syncs below run.
async function configurePlugin(): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, server: string, user: string, password: string, secretId: string) => {
      const p = (app as any).plugins.plugins['nextcloud-sync'];
      p.settings.serverUrl = server;
      p.settings.username = user;
      p.settings.passwordSecretId = secretId;
      p.settings.watchOnChangeEnabled = false;
      app.secretStorage.setSecret(secretId, password);
      await p.saveData?.(p.settings);
    },
    ui.values.NEXTCLOUD_SERVER_URL,
    ui.values.NEXTCLOUD_USER,
    ui.values.NEXTCLOUD_PASSWORD,
    PASSWORD_SECRET_ID,
  );
}

async function restoreWatch(): Promise<void> {
  await browser.executeObsidian(async ({ app }) => {
    const p = (app as any).plugins.plugins['nextcloud-sync'];
    p.settings.watchOnChangeEnabled = true;
    await p.saveData?.(p.settings);
  });
}

// Runs one sync so the engine and its client exist, and returns which of `paths` are already on disk or on the server.
async function prepare(paths: string[]): Promise<string[]> {
  return browser.executeObsidian(async ({ app }, paths: string[]) => {
    const p = (app as any).plugins.plugins['nextcloud-sync'];
    await p.runSyncNow();
    const dirs: any[] = await p.syncEngine.client.getDirectories('');
    const remote = new Set<string>(dirs.map((d) => d.path as string));
    const found: string[] = [];
    for (const path of paths) {
      if (remote.has(path) || (await app.vault.adapter.exists(path))) found.push(path);
    }
    return found;
  }, paths);
}

async function makeFolder(path: string): Promise<void> {
  await browser.executeObsidian(async ({ app }, path: string) => {
    await app.vault.adapter.mkdir(path);
  }, path);
}

// One sync through the plugin's own entry point. runSyncNow returns at once while another sync is running, so retry
// until the engine reports a session newer than the one seen before, then return that session's errors.
async function syncOnce(): Promise<SyncOutcome> {
  return browser.executeObsidian(async ({ app }) => {
    const p = (app as any).plugins.plugins['nextcloud-sync'];
    const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));
    const startedBefore: number | null = p.syncEngine?.getLastSessionSummary()?.startedAt ?? null;
    for (let i = 0; i < 20; i++) {
      await p.runSyncNow();
      const s = p.syncEngine?.getLastSessionSummary();
      if (s && s.completedAt !== null && s.startedAt !== startedBefore) {
        const errors: string[] = s.errors.map((e: any) => `${e.path}: ${e.message}`);
        return { ran: true, errorCount: s.errorCount as number, errors };
      }
      await sleep(500);
    }
    return { ran: false, errorCount: -1, errors: [] };
  });
}

// Disk, vault index and server for one folder. The pause gives Obsidian's file watcher time to index the folder, if it
// ever would, before the index is read. The server side is the complete folder listing, as the engine reads it.
async function inspect(path: string): Promise<FolderState> {
  return browser.executeObsidian(async ({ app }, path: string) => {
    const p = (app as any).plugins.plugins['nextcloud-sync'];
    await new Promise<void>((res) => setTimeout(res, 1000));
    const dirs: any[] = await p.syncEngine.client.getDirectories('');
    return {
      onDisk: await app.vault.adapter.exists(path),
      indexed: app.vault.getAbstractFileByPath(path) !== null,
      remoteDirs: dirs.map((d) => d.path as string),
    };
  }, path);
}

// Removes what the scenario made, server first and then disk, so no sync can bring it back. The shared parents go only
// when this scenario created them and they are empty. Returns the failures instead of throwing, so every step runs.
async function removeFolders(runDir: string, parents: string[]): Promise<string[]> {
  return browser.executeObsidian(async ({ app }, runDir: string, parents: string[]) => {
    const p = (app as any).plugins.plugins['nextcloud-sync'];
    const adapter = app.vault.adapter;
    const client = p.syncEngine?.client;
    const failures: string[] = [];
    const attempt = async (label: string, step: () => Promise<void>): Promise<void> => {
      try {
        await step();
      } catch (e) {
        failures.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    const removeRemote = async (path: string, onlyIfEmpty: boolean): Promise<void> => {
      if (!client) return;
      await attempt(`server ${path}`, async () => {
        if (onlyIfEmpty && !(await client.isRemoteDirEmpty(path))) return;
        await client.deleteCollection(path);
      });
    };
    const removeLocal = async (path: string, onlyIfEmpty: boolean): Promise<void> => {
      await attempt(`disk ${path}`, async () => {
        if (!(await adapter.exists(path))) return;
        if (onlyIfEmpty) {
          const listed = await adapter.list(path);
          if (listed.files.length > 0 || listed.folders.length > 0) return;
        }
        // Always recursive: Obsidian's non-recursive rmdir refuses even an empty folder (EISDIR). A shared parent was
        // checked to be empty just above, and the run folder is the scenario's own.
        await adapter.rmdir(path, true);
      });
    };
    await removeRemote(runDir, false);
    await removeLocal(runDir, false);
    for (const parent of parents) {
      await removeRemote(parent, true);
      await removeLocal(parent, true);
    }
    return failures;
  }, runDir, parents);
}

describe('[dot-dir] a folder outside the vault index survives repeated syncs on desktop', function () {
  after(async function () {
    if (!ui.ok) return;
    try {
      // Deepest first: the shared parents are removed only after the run folder is gone.
      const parents = [SKILLS_DIR, ARCHIVE_DIR].filter((dir) => !preExisting.includes(dir));
      const failures = await removeFolders(RUN_DIR, parents);
      if (failures.length > 0) throw new Error(`cleanup failed: ${failures.join('; ')}`);
    } finally {
      await restoreWatch();
    }
  });

  it('[SPEC:LDE-B2-1] a folder made through the adapter is not in the vault index, is created by the first sync and survives two more', async function () {
    if (!ui.ok) this.skip();
    await configurePlugin();
    preExisting = await prepare([ARCHIVE_DIR, SKILLS_DIR]);

    await makeFolder(LEAF_DIR);
    const before = await inspect(LEAF_DIR);
    // Premise: the folder is on disk but Obsidian does not index it, and the server has not seen it yet.
    expect(before.onDisk).toBe(true);
    expect(before.indexed).toBe(false);
    expect(before.remoteDirs).not.toContain(RUN_DIR);
    expect(before.remoteDirs).not.toContain(LEAF_DIR);

    // Sync 1 creates the whole chain on the server; syncs 2 and 3 must leave it there and on disk.
    const rounds: Array<{ round: number; ran: boolean; errorCount: number; errors: string[]; onDisk: boolean; missingOnServer: string[] }> = [];
    for (const round of [1, 2, 3]) {
      const sync = await syncOnce();
      const state = await inspect(LEAF_DIR);
      rounds.push({
        round,
        ran: sync.ran,
        errorCount: sync.errorCount,
        errors: sync.errors,
        onDisk: state.onDisk,
        missingOnServer: CHAIN.filter((dir) => !state.remoteDirs.includes(dir)),
      });
    }
    expect(rounds).toEqual([1, 2, 3].map((round) => ({
      round, ran: true, errorCount: 0, errors: [], onDisk: true, missingOnServer: [],
    })));
  });
});
