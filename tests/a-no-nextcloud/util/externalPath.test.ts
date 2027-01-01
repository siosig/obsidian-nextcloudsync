// [SPEC:EXT-1] The rule that separates paths outside the vault from vault paths (docs/spec.md §9.3b).
import { describe, it, expect } from '../../testkit';
import {
  isExternalPath,
  assertVaultPath,
  ExternalPathError,
} from '../../../src/util/externalPath';

const EXTERNAL: string[] = [
  'file:/tmp/a.md',
  'file:C:/a.md',
  'file:///a',
  '/file:/a',
  'file:',
  '\\file:/a',
  'file:/tmp/my notes/\u65e5\u672c.md',
];

const INSIDE: string[] = [
  'file.md',
  'file-notes/a.md',
  'sub/file:x.md',
  'my file: a.md',
  'File:/a',
  '',
];

describe('[SPEC:EXT-1] isExternalPath', () => {
  it.each(EXTERNAL)('%j is external', (path) => {
    expect(isExternalPath(path)).toBe(true);
  });

  it.each(INSIDE)('%j is a vault path', (path) => {
    expect(isExternalPath(path)).toBe(false);
  });
});

describe('[SPEC:EXT-1] assertVaultPath', () => {
  it.each(EXTERNAL)('refuses %j', (path) => {
    let caught: unknown;
    try {
      assertVaultPath(path);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ExternalPathError);
    expect(caught).toMatchObject({
      name: 'ExternalPathError',
      path,
      message: `Refusing to use "${path}": it is outside the vault`,
    });
  });

  it.each(INSIDE)('accepts %j', (path) => {
    expect(() => assertVaultPath(path)).not.toThrow();
  });
});
