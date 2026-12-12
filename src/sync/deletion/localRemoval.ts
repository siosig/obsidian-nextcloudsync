// Removes a local path the way the user's "Deleted files" setting says, including paths the vault index
// does not know (dot folders such as `.archive`). docs/spec.md §8.
import { App, TFile, TFolder, Vault, normalizePath } from 'obsidian';
import { StateDB } from '../../data/StateDB';
import { FileLogger } from '../../util/FileLogger';
import { isSafeVaultRelativePath } from '../../network/remotePath';
import { collectSubtreePaths } from './subtreeTracking';

export type TrashOption = 'system' | 'local' | 'none';
export type LocalRemovalTarget = 'folder' | 'any';
export type LocalRemovalOutcome = 'removed' | 'absent';

export interface LocalRemovalDeps {
  app: App;
  stateDB: Pick<StateDB, 'getAllFiles' | 'getAllDirs'>;
  /** Registers a path so the vault event this plugin causes is not fed back to the watcher. */
  markOwnEvent(path: string): void;
  logger?: Pick<FileLogger, 'log'>;
}

/** Obsidian's "Deleted files" setting; any unknown or unreadable value is 'system' (recoverable). */
export function readTrashOption(vault: Vault): TrashOption {
  const value = (vault as Vault & { getConfig?: (key: string) => unknown }).getConfig?.('trashOption');
  return value === 'local' || value === 'none' ? value : 'system';
}

// The set keeps `path` from registering twice when it is already among the tracked directories.
function markSubtreeAsOwn(deps: LocalRemovalDeps, path: string): void {
  const { files, dirs } = collectSubtreePaths(deps.stateDB, path);
  for (const p of new Set([path, ...files, ...dirs])) deps.markOwnEvent(p);
}

async function trashOnDisk(
  adapter: App['vault']['adapter'], option: TrashOption, normalized: string, isFolder: boolean,
): Promise<void> {
  if (option === 'system') {
    if (!(await adapter.trashSystem(normalized))) await adapter.trashLocal(normalized);
  } else if (option === 'local') {
    await adapter.trashLocal(normalized);
  } else if (isFolder) {
    await adapter.rmdir(normalized, true);
  } else {
    await adapter.remove(normalized);
  }
}

/**
 * Removes a local path the way the user's "Deleted files" setting says, including paths outside
 * the vault index (docs/spec.md §8). Throws when the path could not be removed; the caller keeps
 * tracking so the next sync retries.
 */
export async function removeLocalPath(
  deps: LocalRemovalDeps,
  path: string,
  target: LocalRemovalTarget,
): Promise<LocalRemovalOutcome> {
  const entry = deps.app.vault.getAbstractFileByPath(path);
  if (entry instanceof TFolder) {
    // trashFile takes the contents too and Obsidian fires a `delete` event for each; register the subtree
    // as our own so watch mode does not push them to the server as user deletions.
    markSubtreeAsOwn(deps, path);
    await deps.app.fileManager.trashFile(entry);
    return 'removed';
  }
  if (entry instanceof TFile) {
    if (target === 'folder') return 'absent';
    await deps.app.fileManager.trashFile(entry);
    return 'removed';
  }

  if (!path || !isSafeVaultRelativePath(path)) {
    void deps.logger?.log(`delete-local: refused an unsafe path → ${path}`);
    return 'absent';
  }
  const adapter = deps.app.vault.adapter;
  const normalized = normalizePath(path);
  const st = await adapter.stat(normalized);
  if (st === null) return 'absent';
  if (target === 'folder' && st.type !== 'folder') {
    void deps.logger?.log(`delete-local: a file sits where a folder was tracked — not removed → ${path}`);
    return 'absent';
  }
  const isFolder = st.type === 'folder';
  if (isFolder) markSubtreeAsOwn(deps, path);

  const option = readTrashOption(deps.app.vault);
  await trashOnDisk(adapter, option, normalized, isFolder);
  if ((await adapter.stat(normalized)) !== null) {
    throw new Error(`still on disk after removal (Deleted files: ${option})`);
  }
  void deps.logger?.log(`delete-local: removed outside the vault index (Deleted files: ${option}) → ${path}`);
  return 'removed';
}
