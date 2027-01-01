// [SPEC:SEP-5] How a phone user reaches the manual actions with Obsidian's native interface, which has no "Open menu".
// Real gestures: pulling the note down opens the command palette, and a command pinned to the navigation bar is a
// native button outside the DOM, so it is tapped through UiAutomator.
import { browser, expect } from '@wdio/globals';
import { requireAndroidEnv, requireEnvOrSkip } from '../support/env';

requireAndroidEnv();

const SYNC_COMMAND = 'Nextcloud Sync: Sync now';
const MIRROR_COMMAND = 'Nextcloud Sync: Mirror from remote';

interface Calls { sync: number; mirror: number }

async function inNativeContext<T>(fn: () => Promise<T>): Promise<T> {
  const webview = await browser.getAppiumContext();
  await browser.switchAppiumContext('NATIVE_APP');
  try {
    return await fn();
  } finally {
    await browser.switchAppiumContext(webview as string);
  }
}

const calls = (): Promise<Calls> => browser.executeObsidian(() => (window as any).__b3Calls as Calls);

async function pullDownOnce(): Promise<void> {
  await inNativeContext(async () => {
    const { width, height } = await browser.getWindowSize();
    const x = Math.round(width / 2);
    await browser
      .action('pointer', { parameters: { pointerType: 'touch' } })
      .move({ x, y: Math.round(height * 0.55) })
      .down()
      .pause(100)
      .move({ x, y: Math.round(height * 0.8), duration: 500 })
      .pause(300)
      .up()
      .perform();
  });
}

// `$` rejects a selector that matches several elements, and `$$(…)[0]` does not wait for one to appear.
async function isFirstDisplayed(selector: string): Promise<boolean> {
  return (await browser.$$(selector).length) > 0 && browser.$$(selector)[0].isDisplayed();
}

async function openPaletteByPullingDown(): Promise<void> {
  const inputShown = () => isFirstDisplayed('.prompt .prompt-input');
  // A pull is dropped while the note is still being laid out, so repeat it until the palette is there.
  await browser.waitUntil(
    async () => {
      if (await inputShown()) return true;
      await pullDownOnce();
      return browser.waitUntil(inputShown, { timeout: 3_000 }).catch(() => false);
    },
    { timeout: 30_000, timeoutMsg: 'pulling down never opened the command palette' },
  );
}

async function runFromPalette(name: string): Promise<void> {
  await openPaletteByPullingDown();
  await browser.$$('.prompt .prompt-input')[0].setValue(name);
  await browser.waitUntil(() => isFirstDisplayed('.prompt .suggestion-item'), {
    timeout: 10_000,
    timeoutMsg: 'the palette offered no command',
  });
  await browser.$$('.prompt .suggestion-item')[0].click();
  // The next pull must not take the closing palette for a new one.
  await browser.waitUntil(async () => (await browser.$$('.prompt').length) === 0, {
    timeout: 10_000,
    timeoutMsg: 'the command palette never closed',
  });
}

describe('[SPEC:SEP-5] b-3 — the manual actions are reachable as commands on a phone', function () {
  before(async function () {
    requireEnvOrSkip(this);
    // Only the last step is replaced: what is under test is the way from the gesture to the command.
    await browser.executeObsidian(async ({ app }) => {
      const p = (app as any).plugins.plugins['nextcloud-sync'];
      const c = { sync: 0, mirror: 0 };
      (window as any).__b3Calls = c;
      p.runSyncNow = async () => { c.sync += 1; };
      p.runRemoteMirror = async () => { c.mirror += 1; };
      const file = await app.vault.create('entry-points.md', 'body\n');
      await app.workspace.getLeaf(false).openFile(file);
    });
  });

  beforeEach(async function () {
    await browser.executeObsidian(() => { Object.assign((window as any).__b3Calls, { sync: 0, mirror: 0 }); });
  });

  it('runs both actions from the command palette opened by pulling down', async () => {
    await runFromPalette('Sync now');
    await browser.waitUntil(async () => (await calls()).sync === 1, { timeoutMsg: 'Sync now did not run' });
    await runFromPalette('Mirror from remote');
    await browser.waitUntil(async () => (await calls()).mirror === 1, { timeoutMsg: 'Mirror from remote did not run' });
    expect(await calls()).toEqual({ sync: 1, mirror: 1 });
  });

  it('runs both actions with one tap once they are pinned to the navigation bar', async () => {
    // What Settings > Interface > Navigation stores.
    await browser.executeObsidian(({ app }) => {
      (app.vault as any).setConfig('mobileNavbarCommands', [
        'app:show-tab-switcher',
        'nextcloud-sync:sync-now',
        'nextcloud-sync:mirror-from-remote',
      ]);
    });
    await inNativeContext(async () => {
      for (const name of [SYNC_COMMAND, MIRROR_COMMAND]) {
        const button = browser.$(`~${name}`);
        await button.waitForExist({ timeout: 15_000 });
        await button.click();
      }
    });
    await browser.waitUntil(async () => { const c = await calls(); return c.sync + c.mirror >= 2; }, {
      timeoutMsg: 'the pinned commands did not run',
    });
    expect(await calls()).toEqual({ sync: 1, mirror: 1 });
  });
});
