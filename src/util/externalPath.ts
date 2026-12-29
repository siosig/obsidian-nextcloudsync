/** True when `path` points outside the vault: Obsidian resolves a leading `file:` to a real path (docs/spec.md §9.3b). */
export function isExternalPath(path: string): boolean {
  return /^[\\/]*file:/.test(path);
}

export class ExternalPathError extends Error {
  constructor(readonly path: string) {
    super(`Refusing to use "${path}": it is outside the vault`);
    this.name = 'ExternalPathError';
  }
}

/** Throws ExternalPathError when `path` is external. */
export function assertVaultPath(path: string): void {
  if (isExternalPath(path)) throw new ExternalPathError(path);
}
