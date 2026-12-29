import { Command, EventRef, TFile, Workspace } from 'obsidian';
import { isExternalPath } from '../util/externalPath';

export interface FileEntryPointHost {
  app: { workspace: Pick<Workspace, 'getActiveFile' | 'on'> };
  registerEvent(ref: EventRef): void;
  addCommand(command: Command): unknown;
  hasEngine(): boolean;                      // read at event time
  openCompare(file: TFile): void;
  openVersionHistory(file: TFile): void;
}

/** Registers "Show version history", "Compare with remote" (command and file menu). */
export function registerFileEntryPoints(host: FileEntryPointHost): void {
  // Files outside the vault are never synced, so nothing is offered for them (docs/spec.md §9.3b).
  host.addCommand({
    id: 'show-version-history',
    name: 'Show version history',
    checkCallback: (checking: boolean) => {
      const file = host.app.workspace.getActiveFile();
      if (!file || isExternalPath(file.path) || !host.hasEngine()) return false;
      if (checking) return true;
      host.openVersionHistory(file);
      return true;
    },
  });

  host.registerEvent(host.app.workspace.on('file-menu', (menu, file) => {
    // Also on mobile (long-press menu): the diff is a pure Modal + LCS with no Electron deps.
    if (!(file instanceof TFile) || isExternalPath(file.path)) return;
    if (!host.hasEngine()) return;
    menu.addItem(item => item
      .setTitle('Compare with remote')
      .setIcon('git-compare')
      .onClick(() => { host.openCompare(file); }));
  }));

  // Command-palette entry: the reliable entry point on mobile.
  host.addCommand({
    id: 'compare-with-remote',
    name: 'Compare with remote',
    checkCallback: (checking: boolean) => {
      const file = host.app.workspace.getActiveFile();
      if (!(file instanceof TFile) || isExternalPath(file.path) || !host.hasEngine()) return false;
      if (!checking) host.openCompare(file);
      return true;
    },
  });
}
