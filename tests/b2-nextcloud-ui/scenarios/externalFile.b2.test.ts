// Files outside the vault in real Obsidian (docs/spec.md §9.3b): a path starting with "file:" resolves to a real file
// anywhere on the computer, and the app raises modify and delete events for it once it is open. Neither editing such a
// file nor deleting it may reach the server, and an entry of that name already on the server must not touch the file.
// The server is inspected and prepared with raw WebDAV requests, because the plugin's own client refuses these paths.
import { browser, expect } from '@wdio/globals';
import { requireUiEnv } from '../support/env';

const ui = requireUiEnv();
const PASSWORD_SECRET_ID = 'b2-external-file-secret';
const stamp = `${process.pid}-${Date.now()}`;
const EDIT_DIR = `/tmp/b2-external-edit-${stamp}`;
const SERVER_DIR = `/tmp/b2-external-server-${stamp}`;
const EDIT_FILE = `${EDIT_DIR}/note.md`;
const SERVER_FILE = `${SERVER_DIR}/note.md`;
const LOCAL_CONTENT = 'local content of the outside file';
const EDITED_CONTENT = 'edited content of the outside file';
const REMOTE_CONTENT = 'server content under the file: name';

interface SyncOutcome {
  ran: boolean;
  errorCount: number;
  errors: string[];
}

interface DavResponse {
  status: number;
  text: string;
}

// Points the plugin at the test server. Watch mode is on only for the scenario that needs edit events.
async function configurePlugin(watch: boolean): Promise<void> {
  await browser.executeObsidian(
    async ({ app }, server: string, user: string, password: string, secretId: string, watch: boolean) => {
      const p = (app as any).plugins.plugins['nextcloud-sync'];
      p.settings.serverUrl = server;
      p.settings.username = user;
      p.settings.passwordSecretId = secretId;
      p.settings.watchOnChangeEnabled = watch;
      app.secretStorage.setSecret(secretId, password);
      await p.saveData?.(p.settings);
    },
    ui.values.NEXTCLOUD_SERVER_URL,
    ui.values.NEXTCLOUD_USER,
    ui.values.NEXTCLOUD_PASSWORD,
    PASSWORD_SECRET_ID,
    watch,
  );
}

async function setWatch(watch: boolean): Promise<void> {
  await browser.executeObsidian(async ({ app }, watch: boolean) => {
    const p = (app as any).plugins.plugins['nextcloud-sync'];
    p.settings.watchOnChangeEnabled = watch;
    await p.saveData?.(p.settings);
  }, watch);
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

// A raw WebDAV request for `rel` under the sync target ('' = the target itself), encoded per segment as the plugin does.
async function dav(method: string, rel: string, body?: string): Promise<DavResponse> {
  return browser.executeObsidian(
    async ({ app, obsidian }, user: string, password: string, method: string, rel: string, body: string | null) => {
      const client = (app as any).plugins.plugins['nextcloud-sync'].syncEngine.client;
      const path = [client.remoteBase as string, rel].filter((part) => part !== '').join('/');
      const url = `${client.baseUrl as string}/${path.split('/').map((s) => encodeURIComponent(s)).join('/')}`;
      const credentials = String.fromCharCode(...new TextEncoder().encode(`${user}:${password}`));
      const headers: Record<string, string> = { Authorization: `Basic ${btoa(credentials)}`, 'Cache-Control': 'no-cache' };
      if (method === 'PROPFIND') headers.Depth = '1';
      const res = await obsidian.requestUrl({ url, method, headers, body: body ?? undefined, throw: false });
      // MKCOL, PUT and DELETE answers carry no body worth reading.
      return { status: res.status, text: method === 'GET' || method === 'PROPFIND' ? res.text : '' };
    },
    ui.values.NEXTCLOUD_USER,
    ui.values.NEXTCLOUD_PASSWORD,
    method,
    rel,
    body ?? null,
  );
}

// Names of the direct children of one server folder. The first href of a Depth: 1 listing is the folder itself.
async function childNames(rel: string): Promise<string[]> {
  const res = await dav('PROPFIND', rel);
  if (res.status !== 207) throw new Error(`PROPFIND "${rel}" answered ${res.status}`);
  const hrefs = [...res.text.matchAll(/<(?:\w+:)?href>([^<]*)<\/(?:\w+:)?href>/g)]
    .map((m) => decodeURIComponent(m[1]).replace(/\/+$/, ''));
  return hrefs.slice(1).map((href) => href.slice(href.lastIndexOf('/') + 1));
}

async function externalNamesOnServer(): Promise<string[]> {
  return (await childNames('')).filter((name) => name.startsWith('file:'));
}

async function writeOutsideFile(dir: string, path: string, content: string): Promise<void> {
  await browser.executeObsidian(async (_ctx, dir: string, path: string, content: string) => {
    const fs = (window as any).require('fs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path, content);
  }, dir, path, content);
}

async function readOutsideFile(path: string): Promise<string | null> {
  return browser.executeObsidian(async (_ctx, path: string) => {
    const fs = (window as any).require('fs');
    return fs.existsSync(path) ? (fs.readFileSync(path, 'utf8') as string) : null;
  }, path);
}

// Opens the outside file in a new tab. The leaf is remembered before opening, so the cleanup closes it even on failure.
async function openOutsideFile(path: string): Promise<void> {
  await browser.executeObsidian(async ({ app }, path: string) => {
    const file = app.vault.getFileByPath(`file:${path}`);
    if (!file) throw new Error(`the app did not resolve file:${path}`);
    const leaf = app.workspace.getLeaf(true);
    const w = window as any;
    w.b2ExternalLeaves = [...(w.b2ExternalLeaves ?? []), leaf];
    await leaf.openFile(file);
  }, path);
}

// Replaces the text in the open editor and reports whether the app raised modify for the file. The wait covers the
// editor's delayed save, the plugin's edit window and the upload itself.
async function editOpenFile(path: string, content: string): Promise<boolean> {
  return browser.executeObsidian(async ({ app }, path: string, content: string) => {
    let modified = false;
    const ref = app.vault.on('modify', (file) => {
      if (file.path === `file:${path}`) modified = true;
    });
    try {
      const leaves: any[] = (window as any).b2ExternalLeaves;
      leaves[leaves.length - 1].view.editor.setValue(content);
      await new Promise<void>((res) => setTimeout(res, 9000));
    } finally {
      app.vault.offref(ref);
    }
    return modified;
  }, path, content);
}

// Removes what the scenarios made, including what an upload of the outside file would have created on the server. Watch
// mode is off meanwhile, so no removal is propagated. Returns the failures instead of throwing, so every step runs.
async function cleanUp(): Promise<string[]> {
  const failures: string[] = [];
  const attempt = async (label: string, step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (e) {
      failures.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const remove = async (rel: string): Promise<void> => {
    const res = await dav('DELETE', rel);
    if (res.status >= 300 && res.status !== 404) throw new Error(`DELETE answered ${res.status}`);
  };

  await attempt('watch off', () => setWatch(false));
  await attempt('leaves', () => browser.executeObsidian(async () => {
    const w = window as any;
    for (const leaf of w.b2ExternalLeaves ?? []) leaf.detach();
    delete w.b2ExternalLeaves;
  }));
  await attempt('disk', () => browser.executeObsidian(async (_ctx, dirs: string[]) => {
    const fs = (window as any).require('fs');
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }, [EDIT_DIR, SERVER_DIR]));
  for (const dir of [EDIT_DIR, SERVER_DIR]) {
    await attempt(`server file:${dir}`, () => remove(`file:${dir}`));
  }
  // The shared parents go only when nothing is left in them.
  for (const parent of ['file:/tmp', 'file:']) {
    await attempt(`server ${parent}`, async () => {
      const res = await dav('PROPFIND', parent);
      if (res.status === 404) return;
      if ((await childNames(parent)).length === 0) await remove(parent);
    });
  }
  return failures;
}

describe('[external-file] a file outside the vault stays out of the sync on desktop', function () {
  after(async function () {
    if (!ui.ok) return;
    try {
      const failures = await cleanUp();
      if (failures.length > 0) throw new Error(`cleanup failed: ${failures.join('; ')}`);
    } finally {
      await setWatch(true);
    }
  });

  it('[SPEC:EXT-B2-1] editing and deleting an open outside file puts nothing on the server', async function () {
    if (!ui.ok) this.skip();
    await configurePlugin(true);
    // Creates the engine and the vault folder on the server.
    expect((await syncOnce()).ran).toBe(true);
    expect(await externalNamesOnServer()).toEqual([]);

    await writeOutsideFile(EDIT_DIR, EDIT_FILE, LOCAL_CONTENT);
    await openOutsideFile(EDIT_FILE);
    const modified = await editOpenFile(EDIT_FILE, EDITED_CONTENT);
    // Checked before the deletion too: a propagated deletion would hide a propagated upload.
    const afterEdit = await externalNamesOnServer();

    const sync = await syncOnce();
    const afterSync = await externalNamesOnServer();

    await browser.executeObsidian(async (_ctx, path: string) => {
      (window as any).require('fs').unlinkSync(path);
      await new Promise<void>((res) => setTimeout(res, 5000));
    }, EDIT_FILE);
    const afterDelete = await externalNamesOnServer();

    expect({ modified, afterEdit, sync, afterSync, afterDelete }).toEqual({
      modified: true,
      afterEdit: [],
      sync: { ran: true, errorCount: 0, errors: [] },
      afterSync: [],
      afterDelete: [],
    });
  });

  it('[SPEC:EXT-B2-2] an entry named after an outside file on the server changes neither side', async function () {
    if (!ui.ok) this.skip();
    await configurePlugin(false);
    expect((await syncOnce()).ran).toBe(true);
    await writeOutsideFile(SERVER_DIR, SERVER_FILE, LOCAL_CONTENT);

    // MKCOL does not create parents, so each level is made in turn; 405 means it is already there.
    const segments = `file:${SERVER_DIR}`.split('/');
    for (let depth = 1; depth <= segments.length; depth++) {
      expect([201, 405]).toContain((await dav('MKCOL', segments.slice(0, depth).join('/'))).status);
    }
    expect([201, 204]).toContain((await dav('PUT', `file:${SERVER_FILE}`, REMOTE_CONTENT)).status);

    const observe = async () => {
      const sync = await syncOnce();
      const server = await dav('GET', `file:${SERVER_FILE}`);
      return { sync, local: await readOutsideFile(SERVER_FILE), serverStatus: server.status, server: server.text };
    };
    const unchanged = {
      sync: { ran: true, errorCount: 0, errors: [] },
      local: LOCAL_CONTENT,
      serverStatus: 200,
      server: REMOTE_CONTENT,
    };

    const closed = [await observe(), await observe()];
    expect(closed).toEqual([unchanged, unchanged]);

    await openOutsideFile(SERVER_FILE);
    expect(await observe()).toEqual(unchanged);
  });
});
