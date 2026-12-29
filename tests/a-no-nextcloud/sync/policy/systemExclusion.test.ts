// Direct tests for the system-exclusion rules; no [SPEC:...] tags (see localUnchanged.test.ts).
// isSystemExcluded also guards every server-driven deletion before a raw filesystem remove, so the
// precedence between its rules is pinned directly.
import { describe, it, expect, doubles } from '../../../testkit';
import { isSystemExcluded, SystemExclusionContext } from '../../../../src/sync/policy';
import { DIR_BREAKER_REPORT_FILENAME, FILE_BREAKER_REPORT_FILENAME } from '../../../../src/ui/breakerReport';

// Excludes nothing of its own, so every `true` below comes from a rule, not setup.
function ctx(over: Partial<SystemExclusionContext> = {}): SystemExclusionContext {
  return {
    excludedFolders: [],
    isUnderConfigDir: () => false,
    isConfigPathIncluded: () => false,
    ...over,
  };
}

describe('isSystemExcluded — the plugin\'s own artefacts', () => {
  it('excludes atomic-write temp files, current and legacy suffix', () => {
    expect(isSystemExcluded('notes/a.md.ncs.tmp', ctx())).toBe(true);
    expect(isSystemExcluded('notes/a.md.nextcloudsync.tmp', ctx())).toBe(true);
  });

  it('excludes the mass-delete breaker reports at the vault root', () => {
    expect(isSystemExcluded(DIR_BREAKER_REPORT_FILENAME, ctx())).toBe(true);
    expect(isSystemExcluded(FILE_BREAKER_REPORT_FILENAME, ctx())).toBe(true);
  });

  it('matches the breaker reports by exact path, not by name anywhere in the vault', () => {
    // A user's own note that happens to sit in a folder of the same name is ordinary content.
    expect(isSystemExcluded(`archive/${DIR_BREAKER_REPORT_FILENAME}`, ctx())).toBe(false);
  });

  it('excludes this device\'s log only while its output toggle says so', () => {
    const active = ctx({ isActiveLogFile: (p) => p === 'logs/thisdevice.md' });
    expect(isSystemExcluded('logs/thisdevice.md', active)).toBe(true);
    // Another device's log is not written here, so it stays ordinary syncable content.
    expect(isSystemExcluded('logs/otherdevice.md', active)).toBe(false);
    // The hook is optional: a context without it must not throw.
    expect(isSystemExcluded('logs/thisdevice.md', ctx())).toBe(false);
  });
});

describe('isSystemExcluded — hard-excluded machine folders', () => {
  it('excludes .git and .trash and everything beneath them', () => {
    expect(isSystemExcluded('.git', ctx())).toBe(true);
    expect(isSystemExcluded('.git/objects/ab/cdef', ctx())).toBe(true);
    expect(isSystemExcluded('.trash', ctx())).toBe(true);
    expect(isSystemExcluded('.trash/deleted.md', ctx())).toBe(true);
  });

  it('does not catch names that merely start with the same characters', () => {
    // The match is a path-segment prefix, so `.github` and `.gitignore` are ordinary vault content.
    expect(isSystemExcluded('.github/workflows/ci.yml', ctx())).toBe(false);
    expect(isSystemExcluded('.gitignore', ctx())).toBe(false);
    expect(isSystemExcluded('.trashcan/note.md', ctx())).toBe(false);
  });

  it('leaves other root-level dot content syncable', () => {
    expect(isSystemExcluded('.hidden-notes/idea.md', ctx())).toBe(false);
  });
});

describe('isSystemExcluded — the user\'s excluded folders', () => {
  it('excludes a configured folder and its subtree', () => {
    const c = ctx({ excludedFolders: ['Archive'] });
    expect(isSystemExcluded('Archive', c)).toBe(true);
    expect(isSystemExcluded('Archive/2020/old.md', c)).toBe(true);
    expect(isSystemExcluded('Archived/still-mine.md', c)).toBe(false);
  });

  it('applies to ordinary vault files, not just config paths', () => {
    expect(isSystemExcluded('Scratch/tmp.md', ctx({ excludedFolders: ['Scratch'] }))).toBe(true);
  });
});

describe('isSystemExcluded — the config folder', () => {
  const underConfig = { isUnderConfigDir: (p: string) => p.startsWith('.obsidian') };

  it('excludes a config path that no enabled category includes', () => {
    expect(isSystemExcluded('.obsidian/workspace.json', ctx({
      ...underConfig, isConfigPathIncluded: () => false,
    }))).toBe(true);
  });

  it('syncs a config path an enabled category includes', () => {
    expect(isSystemExcluded('.obsidian/bookmarks.json', ctx({
      ...underConfig, isConfigPathIncluded: (p) => p.endsWith('bookmarks.json'),
    }))).toBe(false);
  });

  it('never consults the config resolver for ordinary vault files', () => {
    const isConfigPathIncluded = doubles.fn(() => false);
    expect(isSystemExcluded('notes/a.md', ctx({ ...underConfig, isConfigPathIncluded }))).toBe(false);
    expect(isConfigPathIncluded).not.toHaveBeenCalled();
  });
});

describe('isSystemExcluded — precedence, as the remote-deletion scope guard relies on it', () => {
  it('keeps .git excluded even if the config resolver would include it', () => {
    // Order matters: a resolver that said yes to everything must not be able to unlock a repo.
    expect(isSystemExcluded('.git/config', ctx({
      isUnderConfigDir: () => true, isConfigPathIncluded: () => true,
    }))).toBe(true);
  });

  it('keeps a hard exclusion in force regardless of the user\'s list being empty', () => {
    expect(isSystemExcluded('.trash/x.md', ctx({ excludedFolders: [] }))).toBe(true);
  });

  it('protects community plugins, which the resolver reports as never included', () => {
    expect(isSystemExcluded('.obsidian/plugins/some-plugin/main.js', ctx({
      isUnderConfigDir: () => true, isConfigPathIncluded: () => false,
    }))).toBe(true);
  });

  it('tolerates a missing excludedFolders list rather than throwing on it', () => {
    // Callers build this context from settings that older installs may not carry.
    expect(isSystemExcluded('notes/a.md', ctx({
      excludedFolders: undefined as unknown as readonly string[],
    }))).toBe(false);
  });
});

describe('isSystemExcluded — a dot folder below a regular folder is out of scope (docs/spec.md §9.3a)', () => {
  it.each(['Example/.hidden', 'Example/.hidden/child', 'a/b/.c/d.md'])('excludes %s', (path) => {
    expect(isSystemExcluded(path, ctx())).toBe(true);
  });

  it.each(['.archive', '.archive/x/.y', 'Notes/A', 'Notes/file.v2.md'])('keeps %s in scope', (path) => {
    expect(isSystemExcluded(path, ctx())).toBe(false);
  });

  it('leaves the config-folder rules alone: an included theme folder stays in scope', () => {
    const included = ctx({ isUnderConfigDir: (p) => p.startsWith('.obsidian'), isConfigPathIncluded: () => true });
    expect(isSystemExcluded('.obsidian/themes/Minimal', included)).toBe(false);
  });
});
