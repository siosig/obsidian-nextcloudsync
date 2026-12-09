// Helpers for the large-download b-3 scenario (docs/spec.md §9.4b). The files are tens of MiB, so everything that
// touches their bytes stays out of the Obsidian WebView: the content is generated and hashed in plain Node in the
// wdio runner, and the device-side hash is computed by `sha256sum` through `mobile: shell`. Reading the file back
// with `adapter.readBinary` would load all of it into the Java heap, so the very crash under test would break the
// measurement.
import { createHash, randomBytes } from 'node:crypto';
import { browser } from '@wdio/globals';
import { OBSIDIAN_PACKAGE } from './android';

// `support/android.ts` keeps its own `shell` private, so the same one-liner lives here.
async function shell(command: string, args: string[] = []): Promise<string> {
  return (await browser.execute('mobile: shell', { command, args })) as string;
}

// Single-quotes `value` for the device shell.
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// Runs `script` with `sh -c` on the device. `mobile: shell` joins its arguments with spaces and the device shell
// parses the result again, so the script has to travel as one quoted argument (wdio-obsidian-service does the
// same); separate arguments would be split apart and the script would no longer parse.
async function deviceScript(script: string): Promise<string> {
  return shell('sh', ['-c', shQuote(script)]);
}

/**
 * PUTs `byteLength` random bytes to `remoteUrl` (the full URL of the file inside the vault's remote folder, as
 * built by `davUrl`) and returns their SHA-256 (hex). `auth` is the complete `Authorization` header value.
 * Random bytes do not compress, so the transfer size equals `byteLength`.
 */
export async function putRandomFile(remoteUrl: string, auth: string, byteLength: number): Promise<string> {
  const body = randomBytes(byteLength);
  const res = await fetch(remoteUrl, {
    method: 'PUT',
    headers: { Authorization: auth },
    body: body as unknown as BodyInit,
  });
  if (res.status !== 201 && res.status !== 204) {
    throw new Error(`PUT ${remoteUrl} (${byteLength} bytes) answered ${res.status}`);
  }
  return createHash('sha256').update(body).digest('hex');
}

/**
 * SHA-256 (hex) of a vault file computed on the device (`sha256sum`), or null when the file is absent.
 * The script ends with exit code 0 even when the file is missing, so an absent file is told apart from a failed
 * `mobile: shell` call (which throws).
 */
export async function deviceSha256(vaultRelativePath: string): Promise<string | null> {
  const vaultPath = (await browser.getObsidianPage()).getVaultPath();
  if (!vaultPath) throw new Error('the device vault path is unknown');
  const file = shQuote(`${vaultPath.replace(/\/+$/, '')}/${vaultRelativePath}`);
  const out = (await deviceScript(`if [ -f ${file} ]; then sha256sum ${file}; else echo MISSING; fi`)).trim();
  if (out === 'MISSING') return null;
  const hex = /^[0-9a-f]{64}/.exec(out);
  if (!hex) throw new Error(`unexpected sha256sum output for "${vaultRelativePath}": ${out.slice(0, 200)}`);
  return hex[0];
}

/**
 * True while the Obsidian process is running (`pidof md.obsidian`). `pidof` exits non-zero when there is no such
 * process, which `mobile: shell` reports as a failure, so the exit code is turned into output here.
 */
export async function obsidianAlive(): Promise<boolean> {
  const out = (await deviceScript(`pidof ${shQuote(OBSIDIAN_PACKAGE)} || echo DEAD`)).trim();
  return out.length > 0 && out !== 'DEAD';
}

/** The device's `dalvik.vm.heapgrowthlimit` (`getprop`), e.g. `256m`. */
export async function heapGrowthLimit(): Promise<string> {
  return (await shell('getprop', ['dalvik.vm.heapgrowthlimit'])).trim();
}
