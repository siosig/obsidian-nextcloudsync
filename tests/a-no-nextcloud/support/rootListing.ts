// The vault-root listing an adapter double answers with, derived from the paths of its disk: the first segment of every
// path is an entry, and it is a folder when the path goes deeper or is itself listed as a folder. The guard of
// docs/spec.md §9.3a (EXCL-ALIAS-5) compares `exists` with this listing, so a double that answers `exists` must answer
// `list` from the same paths.
export function rootListing(
  files: Iterable<string>,
  folders: Iterable<string> = [],
): { files: string[]; folders: string[] } {
  const rootFiles = new Set<string>();
  const rootFolders = new Set<string>();
  for (const path of files) {
    const slash = path.indexOf('/');
    if (slash < 0) rootFiles.add(path);
    else rootFolders.add(path.slice(0, slash));
  }
  for (const path of folders) {
    const slash = path.indexOf('/');
    rootFolders.add(slash < 0 ? path : path.slice(0, slash));
  }
  return { files: [...rootFiles], folders: [...rootFolders] };
}
