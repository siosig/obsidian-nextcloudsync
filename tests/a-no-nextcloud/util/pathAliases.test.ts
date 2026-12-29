// [SPEC:EXCL-ALIAS-1] A file system can reach one entry under several names, so the protected folder names are
// matched through a canonical form and a short-name rule instead of by exact spelling (docs/spec.md §9.3a).
// The spelling classes come from the name rules of Windows (trailing dots and spaces, stream suffixes, short
// names), macOS (zero-width code points) and the case folding of both. They are pinned here as pure rules;
// no test here runs on a real file system of those platforms.
import { describe, it, expect } from '../../testkit';
import {
  canonicalName,
  isNameAlias,
  isUnderFolderAlias,
  isAliasSpelling,
} from '../../../src/util/pathAliases';

describe('[SPEC:EXCL-ALIAS-1] canonicalName', () => {
  it.each<[string, string, string]>([
    ['exact spelling', '.git', '.git'],
    ['upper case', '.GIT', '.git'],
    ['mixed case', '.Obsidian', '.obsidian'],
    ['one trailing dot', '.git.', '.git'],
    ['trailing dots and spaces', '.git. . .', '.git'],
    ['one trailing space', '.trash ', '.trash'],
    ['an NTFS directory stream suffix', '.git::$INDEX_ALLOCATION', '.git'],
    ['a named stream suffix', '.obsidian:stream', '.obsidian'],
    ['a zero-width non-joiner inside', '.g\u200cit', '.git'],
    ['a byte order mark at the end', '.git\ufeff', '.git'],
    ['a bidirectional control code point', '.tra\u202ash', '.trash'],
    ['a long s, which upper-cases to S', '.tra\u017fh', '.trash'],
    ['a dotless i, which upper-cases to I', '.obs\u0131dian', '.obsidian'],
  ])('%s: %j folds to %j', (_label, input, expected) => {
    expect(canonicalName(input)).toBe(expected);
  });

  it.each<[string]>([['.github'], ['.gitignore'], ['.trashcan'], ['.git.d'], ['git'], ['.obsidian-notes'], ['']])(
    'does not fold the different name %j into a protected one',
    (input) => {
      expect(['.git', '.trash', '.obsidian']).not.toContain(canonicalName(input));
    },
  );
});

describe('[SPEC:EXCL-ALIAS-1] isNameAlias', () => {
  it.each<[string, string, boolean]>([
    ['.git', '.git', true],
    ['.GIT', '.git', true],
    ['.Git.', '.git', true],
    ['.git::$INDEX_ALLOCATION', '.git', true],
    // Windows short names: the first six letters and digits of the protected name, then ~ and digits.
    ['GIT~1', '.git', true],
    ['git~12', '.git', true],
    ['TRASH~1', '.trash', true],
    ['OBSIDI~1', '.obsidian', true],
    ['obsidi~2', '.obsidian', true],
    // The short-name rule is no prefix match.
    ['GIT~', '.git', false],
    ['GIT~x', '.git', false],
    ['GIT~1x', '.git', false],
    ['GIT', '.git', false],
    ['git', '.git', false],
    ['OBSID~1', '.obsidian', false],
    ['TRASH~1', '.git', false],
    ['.gitignore', '.git', false],
    ['.github', '.git', false],
    ['.trashcan', '.trash', false],
    ['.obsidian-notes', '.obsidian', false],
  ])('%j against %j -> %s', (candidate, protectedName, expected) => {
    expect(isNameAlias(candidate, protectedName)).toBe(expected);
  });

  it('derives the short name of a renamed config folder from its own name', () => {
    expect(isNameAlias('CONFIG~1', '.config')).toBe(true);
    expect(isNameAlias('OBSIDI~1', '.config')).toBe(false);
  });

  it('applies no short-name rule to a name that is not a plain ASCII name', () => {
    expect(isNameAlias('MY~1', 'my folder')).toBe(false);
    expect(isNameAlias('MY~1', '.my.folder')).toBe(false);
  });
});

describe('[SPEC:EXCL-ALIAS-1] isUnderFolderAlias', () => {
  it.each<[string, string, boolean]>([
    ['.git', '.git', true],
    ['.git/config', '.git', true],
    ['.GIT/objects/ab', '.git', true],
    ['.Trash/note.md', '.trash', true],
    ['.git./config', '.git', true],
    ['GIT~1/config', '.git', true],
    ['.Obsidian/snippets/a.css', '.obsidian', true],
    // Only the first segment can be the protected folder.
    ['Notes/.git/config', '.git', false],
    ['Notes/.Obsidian/x', '.obsidian', false],
    // Folder boundary: names that share a prefix, and files, are no matches.
    ['.gitignore', '.git', false],
    ['.github/workflows/ci.yml', '.git', false],
    ['.trashcan/x.md', '.trash', false],
    ['.obsidian-notes/x.md', '.obsidian', false],
    ['note.md', '.git', false],
    ['', '.git', false],
  ])('%j under %j -> %s', (path, folder, expected) => {
    expect(isUnderFolderAlias(path, folder)).toBe(expected);
  });

  it('compares a config folder of several segments segment by segment', () => {
    expect(isUnderFolderAlias('Config/Obsidian/x.json', 'config/obsidian')).toBe(true);
    expect(isUnderFolderAlias('config/obsidian', 'config/obsidian')).toBe(true);
    expect(isUnderFolderAlias('config/other/x.json', 'config/obsidian')).toBe(false);
    expect(isUnderFolderAlias('config', 'config/obsidian')).toBe(false);
    expect(isUnderFolderAlias('other/obsidian/x.json', 'config/obsidian')).toBe(false);
  });
});

describe('[SPEC:EXCL-ALIAS-1] isAliasSpelling', () => {
  it.each<[string, string, boolean]>([
    ['.Obsidian/snippets/a.css', '.obsidian', true],
    ['.OBSIDIAN', '.obsidian', true],
    ['OBSIDI~1/x', '.obsidian', true],
    ['.git./x', '.git', true],
    // The exact spelling is the protected folder itself, not an alias of it.
    ['.obsidian/snippets/a.css', '.obsidian', false],
    ['.obsidian', '.obsidian', false],
    ['notes/x.md', '.obsidian', false],
    ['.obsidian-notes/x.md', '.obsidian', false],
  ])('%j for %j -> %s', (path, folder, expected) => {
    expect(isAliasSpelling(path, folder)).toBe(expected);
  });
});

describe('[SPEC:EXCL-ALIAS-1] the canonical form normalises to NFC', () => {
  it('a composed and a decomposed spelling of one name are the same name', () => {
    expect(canonicalName('\u00e9t\u00e9')).toBe(canonicalName('e\u0301te\u0301'));
    expect(isNameAlias('e\u0301te\u0301', '\u00e9t\u00e9')).toBe(true);
    expect(isUnderFolderAlias('Cafe\u0301/a.md', 'Caf\u00e9')).toBe(true);
  });

  it('names that only share a base letter stay different', () => {
    expect(isNameAlias('e\u0301te', '\u00e9t\u00e9')).toBe(false);
  });
});
