// The last check before the local disk is changed on behalf of the server (docs/spec.md §9.3a, EXCL-ALIAS-5).
// The scope predicate and the alias match of src/util/pathAliases.ts work on spellings; a file system may resolve a name
// under a rule those do not know. This guard asks the file system itself, and only reads.
import { DataAdapter, Vault, normalizePath } from 'obsidian';
import { canonicalName } from '../util/pathAliases';
import { isProtectedAliasSpelling } from '../util/excludedFolders';
import { isExternalPath } from '../util/externalPath';

export class ProtectedPathError extends Error {
  constructor(readonly path: string, reason: string) {
    super(`Refusing to change "${path}": ${reason}`);
    this.name = 'ProtectedPathError';
  }
}

type ListingAdapter = Pick<DataAdapter, 'exists' | 'list'>;

function firstSegment(path: string): string {
  const trimmed = path.replace(/^\/+/, '');
  const slash = trimmed.indexOf('/');
  return slash < 0 ? trimmed : trimmed.slice(0, slash);
}

export class ProtectedPathGuard {
  // The vault root as it was last listed: the exact spelling of every entry, and the canonical form of each.
  private entries = new Set<string>();
  private canonicalEntries = new Set<string>();

  constructor(private readonly adapter: ListingAdapter, private readonly configDir: string | undefined) {}

  /** Resolves when the first segment of `path` may be changed. Rejects with ProtectedPathError, or with the disk's own error. */
  async assertAllowed(path: string): Promise<void> {
    if (isExternalPath(path)) throw new ProtectedPathError(path, 'it is outside the vault');
    const first = firstSegment(path);
    if (first === '') return;
    if (isProtectedAliasSpelling(path, this.configDir)) {
      throw new ProtectedPathError(path, 'its first segment is another spelling of a protected folder');
    }
    if (this.entries.has(first)) return;
    if (!(await this.adapter.exists(first))) return;
    // Each miss reads the listing itself, so that a read never predates the existence check it answers.
    await this.readListing();
    if (this.entries.has(first) || this.canonicalEntries.has(canonicalName(first))) return;
    throw new ProtectedPathError(path, 'its first segment resolves to an existing entry that is listed under another name');
  }

  private async readListing(): Promise<void> {
    const listing = await this.adapter.list(normalizePath(''));
    const names = [...listing.files, ...listing.folders].map((entry) => entry.replace(/^\/+/, ''));
    this.entries = new Set(names);
    this.canonicalEntries = new Set(names.map(canonicalName));
  }
}

// One guard per adapter and configuration folder, so that every place that changes the disk shares the listing it kept.
const guards = new WeakMap<object, Map<string, ProtectedPathGuard>>();

export function protectedPathGuardFor(adapter: ListingAdapter, configDir: string | undefined): ProtectedPathGuard {
  let perConfigDir = guards.get(adapter);
  if (perConfigDir === undefined) {
    perConfigDir = new Map();
    guards.set(adapter, perConfigDir);
  }
  const key = configDir ?? '';
  let guard = perConfigDir.get(key);
  if (guard === undefined) {
    guard = new ProtectedPathGuard(adapter, configDir);
    perConfigDir.set(key, guard);
  }
  return guard;
}

/** Creates a local folder for the server once the guard approves its path; the one entry the folder-creating routes share. */
export async function mkdirGuarded(vault: Pick<Vault, 'adapter' | 'configDir'>, path: string): Promise<void> {
  const normalized = normalizePath(path);
  await protectedPathGuardFor(vault.adapter, vault.configDir).assertAllowed(normalized);
  await vault.adapter.mkdir(normalized);
}
