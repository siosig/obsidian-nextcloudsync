import { describe, it, expect } from '../../testkit';
import { SyncEngine } from '../../../src/sync/SyncEngine';
import { DavSyncSettings } from '../../../src/types';
import { DIR_BREAKER_REPORT_FILENAME, FILE_BREAKER_REPORT_FILENAME } from '../../../src/ui/breakerReport';

// [SPEC:EXCL-HARD-1] Machine-managed vault-root folders (.git, .trash) are PERMANENTLY excluded from sync,
// regardless of the user's excludedFolders list. `.trash` is Obsidian's device-local trash (syncing it churns
// against the plugin's own trashFile-based deletion); `.git` is a repository whose piecewise sync corrupts it
// (discussion #6). The exclusion is a TARGETED list, not "all dotfolders": .archive/, .env etc. must still sync.
// (docs/spec.md §9.3a)

function isSystemExcluded(path: string, over: Record<string, unknown> = {}, configDir = '.obsidian'): boolean {
  const settings = {
    configDir,
    logsFolder: '',
    loggingEnabled: false,
    syncConfigFolder: false,
    excludedFolders: [],
    configSync: { appearance: false, themesSnippets: false, hotkeys: false, corePlugins: false, bookmarks: false },
    ...over,
  } as unknown as DavSyncSettings;
  const engine = new SyncEngine({
    app: {}, settings, configDir, pluginDir: `${configDir}/plugins/nextcloud-sync`,
    localAdapter: {}, stateDB: {}, statusBar: {}, webdavFactory: {},
  } as never);
  return (engine as unknown as { isSystemExcluded(p: string): boolean }).isSystemExcluded(path);
}

describe('[SPEC:EXCL-HARD-1] hard-excluded machine folders (.git / .trash)', () => {
  it('excludes the .trash folder and everything under it', () => {
    expect(isSystemExcluded('.trash')).toBe(true);
    expect(isSystemExcluded('.trash/note.md')).toBe(true);
    expect(isSystemExcluded('.trash/sub/deep.md')).toBe(true);
  });

  it('excludes the .git folder and everything under it', () => {
    expect(isSystemExcluded('.git')).toBe(true);
    expect(isSystemExcluded('.git/config')).toBe(true);
    expect(isSystemExcluded('.git/objects/ab/cdef')).toBe(true);
  });

  it('preserves sync of non-machine root dot content (Task 7: .archive/, .env)', () => {
    expect(isSystemExcluded('.archive/note.md')).toBe(false);
    expect(isSystemExcluded('.env')).toBe(false);
  });

  it('matches at a folder boundary — siblings and same-prefix files are NOT excluded', () => {
    // `.trashcan/` and `.github/` merely share a prefix; they are distinct folders → syncable.
    expect(isSystemExcluded('.trashcan/x.md')).toBe(false);
    expect(isSystemExcluded('.github/workflows/ci.yml')).toBe(false);
    // `.gitignore` is a user file, not the `.git` folder → syncable.
    expect(isSystemExcluded('.gitignore')).toBe(false);
  });

  it('does not touch ordinary vault files', () => {
    expect(isSystemExcluded('note.md')).toBe(false);
    expect(isSystemExcluded('folder/sub/doc.md')).toBe(false);
  });
});

// [SPEC:EXCL-ALIAS-2] [SPEC:EXCL-ALIAS-3] The protected names match as a file system resolves them: a path whose first
// segment is another spelling of `.git`, `.trash` or the config folder is as much out of scope as the exact spelling.
// (docs/spec.md §9.3a; the spellings themselves are pinned in util/pathAliases.test.ts)
describe('[SPEC:EXCL-ALIAS-2] .git and .trash match under every spelling', () => {
  it.each([
    '.GIT', '.Git/config', '.GIT/objects/ab/cdef', '.git./objects/x', '.git /x', '.git::$INDEX_ALLOCATION/x', 'GIT~1/objects/x',
    '.TRASH', '.Trash/note.md', '.trash./note.md', 'TRASH~1/note.md',
  ])('excludes %s', (path) => {
    expect(isSystemExcluded(path)).toBe(true);
  });

  it('keeps matching at a folder boundary: prefix siblings, files and nested names stay in scope', () => {
    expect(isSystemExcluded('.GITHUB/workflows/ci.yml')).toBe(false);
    expect(isSystemExcluded('.GITIGNORE')).toBe(false);
    expect(isSystemExcluded('.TRASHCAN/x.md')).toBe(false);
    expect(isSystemExcluded('GIT/readme.md')).toBe(false);
    expect(isSystemExcluded('.ARCHIVE/note.md')).toBe(false);
  });
});

describe('[SPEC:EXCL-ALIAS-3] the config folder is recognised under every spelling; inclusion stays exact', () => {
  const allOn = { syncConfigFolder: true, configSync: { bookmarks: true, others: true } };

  it.each([
    '.Obsidian/snippets/a.css', '.OBSIDIAN/snippets/a.css', '.obsidian./snippets/a.css', 'OBSIDI~1/snippets/a.css',
    '.Obsidian/appearance.json', '.Obsidian/bookmarks.json', '.Obsidian',
  ])('excludes %s with config sync off and with every category on', (path) => {
    expect(isSystemExcluded(path)).toBe(true);
    expect(isSystemExcluded(path, allOn)).toBe(true);
  });

  it('still includes the exact spelling of a config file the user turned on', () => {
    expect(isSystemExcluded('.obsidian/appearance.json', allOn)).toBe(false);
    expect(isSystemExcluded('.obsidian/bookmarks.json', allOn)).toBe(false);
  });

  it('recognises a renamed config folder under every spelling too', () => {
    expect(isSystemExcluded('.config-x/app.json', allOn, '.config-x')).toBe(false);
    expect(isSystemExcluded('.CONFIG-X/app.json', allOn, '.config-x')).toBe(true);
    expect(isSystemExcluded('CONFIG~1/app.json', allOn, '.config-x')).toBe(true);
    expect(isSystemExcluded('.obsidian/snippets/a.css', allOn, '.config-x')).toBe(false);
  });

  it('does not treat a prefix sibling or a nested name as the config folder', () => {
    expect(isSystemExcluded('.obsidian-notes/a.md', allOn)).toBe(false);
    expect(isSystemExcluded('.OBSIDIANX/a.md', allOn)).toBe(false);
  });

  it('keeps the user\'s own excluded folders case-sensitive', () => {
    expect(isSystemExcluded('Private/a.md', { excludedFolders: ['Private'] })).toBe(true);
    expect(isSystemExcluded('private/a.md', { excludedFolders: ['Private'] })).toBe(false);
  });
});

// The mass-delete breaker report notes (fixed vault-root filenames, regenerated on demand: src/ui/breakerReport.ts)
// are device-local diagnostic snapshots, not vault content. Like the per-device debug log (isActiveLogFile),
// syncing a snapshot that is about to be overwritten just churns.
describe('[SPEC:MDV-5] breaker report notes are excluded from sync (feature 056)', () => {
  it('excludes both fixed report filenames at the vault root', () => {
    expect(isSystemExcluded(DIR_BREAKER_REPORT_FILENAME)).toBe(true);
    expect(isSystemExcluded(FILE_BREAKER_REPORT_FILENAME)).toBe(true);
  });

  it('does not exclude an ordinary vault file with a similar-looking name', () => {
    expect(isSystemExcluded('nextcloud-sync-dir-breaker-report-old.md')).toBe(false);
    expect(isSystemExcluded('notes/nextcloud-sync-dir-breaker-report.md')).toBe(false);
  });
});
