// Direct tests for the small path predicates; only the dot-segment predicates carry a [SPEC:...] tag
// (see localUnchanged.test.ts for the untagged convention).
// Each is load bearing: parentDir keys the per-directory serialisation that avoids Nextcloud's 423
// directory locks, isDotName gates the adapter walk that covers what Vault.getFiles() omits,
// hasDotSegment / isNestedDotPath decide which paths Obsidian's vault index omits and which paths are
// out of sync scope, and isTextEligible decides whether Compare offers a text diff.
import { describe, it, expect } from '../../../testkit';
import {
  parentDir,
  isDotName,
  isTextEligible,
  hasDotSegment,
  isNestedDotPath,
  isSystemExcluded,
} from '../../../../src/sync/policy';

describe('parentDir', () => {
  it('returns the empty string for a root-level file', () => {
    // Root-level files must all land on the same chain key, not on distinct ones.
    expect(parentDir('note.md')).toBe('');
  });

  it('returns the directory portion for a nested path', () => {
    expect(parentDir('a/note.md')).toBe('a');
    expect(parentDir('a/b/c/note.md')).toBe('a/b/c');
  });

  it('groups siblings onto one key and separates different directories', () => {
    expect(parentDir('a/one.md')).toBe(parentDir('a/two.md'));
    expect(parentDir('a/one.md')).not.toBe(parentDir('b/one.md'));
  });

  it('treats a trailing slash as naming the directory itself', () => {
    expect(parentDir('a/b/')).toBe('a/b');
  });
});

describe('isDotName', () => {
  it('looks at the last segment only', () => {
    expect(isDotName('.hidden')).toBe(true);
    expect(isDotName('a/.hidden')).toBe(true);
    // The parent being dot-prefixed does not make the child one.
    expect(isDotName('.config/visible.md')).toBe(false);
    expect(isDotName('a/visible.md')).toBe(false);
  });

  it('handles a bare root path', () => {
    expect(isDotName('note.md')).toBe(false);
    expect(isDotName('')).toBe(false);
  });
});

describe('hasDotSegment / isNestedDotPath', () => {
  // [SPEC:NDP-1] path, hasDotSegment, isNestedDotPath
  const table: Array<[string, boolean, boolean]> = [
    ['', false, false],
    ['Notes/A', false, false],
    ['.archive', true, false],
    ['.archive/x/.y', true, false],
    ['.obsidian/themes/Minimal', true, false],
    ['Example/.hidden', true, true],
    ['Example/.hidden/child', true, true],
    ['a/b/.c/d.md', true, true],
    // A dot inside a name is not a dot-prefixed segment.
    ['Notes/file.v2.md', false, false],
    // An empty segment is not a dot-prefixed segment.
    ['a//b', false, false],
  ];

  it.each(table)('[SPEC:NDP-1] %j → hasDotSegment %j, isNestedDotPath %j', (path, dotSeg, nested) => {
    expect(hasDotSegment(path)).toBe(dotSeg);
    expect(isNestedDotPath(path)).toBe(nested);
  });

  // [SPEC:NDP-1] The same table through the scope rule: only a nested dot path is out of scope; root dot paths
  // and config-folder paths are decided by the rules that existed before.
  it('[SPEC:NDP-1] isSystemExcluded is true exactly for the nested dot paths of the table', () => {
    const context = {
      excludedFolders: [] as readonly string[],
      isUnderConfigDir: (p: string): boolean => p.startsWith('.obsidian'),
      isConfigPathIncluded: (): boolean => true,
    };
    for (const [path, , nested] of table) {
      if (path === '') continue; // the vault root is never a path to judge
      expect({ path, excluded: isSystemExcluded(path, context) }).toEqual({ path, excluded: nested });
    }
  });
});

describe('isTextEligible', () => {
  const types = ['md', 'txt', 'json'];

  it('accepts a configured extension', () => {
    expect(isTextEligible('notes/a.md', types)).toBe(true);
    expect(isTextEligible('data/a.json', types)).toBe(true);
  });

  it('compares case-insensitively', () => {
    expect(isTextEligible('notes/A.MD', types)).toBe(true);
  });

  it('rejects an extension that is not configured', () => {
    expect(isTextEligible('img/a.png', types)).toBe(false);
  });

  it('rejects a file with no extension at all', () => {
    expect(isTextEligible('LICENSE', types)).toBe(false);
  });

  it('reads the extension after the last dot', () => {
    expect(isTextEligible('archive/notes.md.txt', types)).toBe(true);
    expect(isTextEligible('archive/notes.txt.png', types)).toBe(false);
  });

  it('treats a dotfile with no extension as ineligible', () => {
    // '.md' has its dot at index 0, so the segment after it is the whole name — this asserts what
    // the current rule does with it, since a leading-dot name is not an extension.
    expect(isTextEligible('.gitignore', types)).toBe(false);
  });

  it('accepts nothing when the configured list is empty', () => {
    expect(isTextEligible('notes/a.md', [])).toBe(false);
  });
});
