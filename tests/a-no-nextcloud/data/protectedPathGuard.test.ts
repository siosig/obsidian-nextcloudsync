// [SPEC:EXCL-ALIAS-5] The read-only check that every place changing the local disk on behalf of the server asks first:
// the decision order, the listing it keeps, its failure paths and the three content-write entries of LocalAdapter.
// The disk resolves names like a case-insensitive file system, plus a rule `canonicalName` does not model (U+00AD), so
// these cases are ones the list of spellings alone cannot refuse.
import { Vault } from 'obsidian';
import { describe, it, expect, doubles } from '../../testkit';
import { LocalAdapter } from '../../../src/data/LocalAdapter';
import {
  ProtectedPathError,
  ProtectedPathGuard,
  protectedPathGuardFor,
} from '../../../src/data/ProtectedPathGuard';
import { makeAliasingDisk, SOFT_HYPHEN, AliasingDisk } from '../support/aliasingDisk';

const CONFIG_DIR = '.obsidian';
const UNMODELLED_GIT = `.git${SOFT_HYPHEN}`;
const UNMODELLED_CONFIG = `${CONFIG_DIR}${SOFT_HYPHEN}`;

function vaultDisk(): AliasingDisk {
  const disk = makeAliasingDisk();
  for (const folder of ['.git', '.git/hooks', '.obsidian', '.obsidian/plugins', '.obsidian/plugins/own', 'Notes', 'Docs']) {
    disk.addFolder(folder);
  }
  disk.addFile('README.md', 'readme');
  disk.addFile('Notes/a.md', 'a');
  return disk;
}

const guardFor = (disk: AliasingDisk): ProtectedPathGuard => new ProtectedPathGuard(disk.adapter, CONFIG_DIR);

describe('[SPEC:EXCL-ALIAS-5] the test disk models the attack it guards against', () => {
  it('an unguarded write through an unmodelled spelling lands inside the protected folder', async () => {
    const disk = vaultDisk();
    await disk.adapter.write(`${UNMODELLED_GIT}/hooks/x`, 'payload');
    expect(disk.nodes.get('.git/hooks/x')).toBe('file');
    expect(disk.nodes.has(`${UNMODELLED_GIT}/hooks/x`)).toBe(false);
  });

  it('a case-only spelling and a composed/decomposed spelling reach the listed entry too', async () => {
    const disk = vaultDisk();
    disk.addFolder('\u00e9t\u00e9');
    expect(await disk.adapter.exists('notes')).toBe(true);
    expect(await disk.adapter.exists('e\u0301te\u0301')).toBe(true);
    expect((await disk.adapter.list('')).folders).not.toContain('notes');
  });
});

describe('[SPEC:EXCL-ALIAS-5] ProtectedPathGuard decision order', () => {
  it('allows the exact spelling of every entry, protected ones included', async () => {
    const guard = guardFor(vaultDisk());
    for (const path of ['.obsidian/plugins/own/data.json', 'Notes/a.md', '.git/config', 'README.md', 'Docs/new/deep/b.md']) {
      await expect(guard.assertAllowed(path)).resolves.toBeUndefined();
    }
  });

  it('allows a new top-level folder and a new root file (nothing of that name exists)', async () => {
    const disk = vaultDisk();
    const guard = guardFor(disk);
    await expect(guard.assertAllowed('Fresh/a.md')).resolves.toBeUndefined();
    await expect(guard.assertAllowed('fresh-file.md')).resolves.toBeUndefined();
    expect(disk.calls.list).toBe(0);
  });

  it('refuses a modelled alias of a protected name by name alone, even when the protected folder does not exist', async () => {
    const disk = makeAliasingDisk();
    const guard = guardFor(disk);
    for (const path of ['.Git/hooks/x', '.GIT/config', '.Trash/n.md', '.Obsidian/plugins/p/main.js', 'GIT~1/x', '.obsidian./x']) {
      await expect(guard.assertAllowed(path)).rejects.toBeInstanceOf(ProtectedPathError);
    }
    expect(disk.calls).toEqual({ exists: 0, list: 0 });
  });

  it('knows no config folder when none is given, and still refuses the alias spellings of .git and .trash', async () => {
    const guard = new ProtectedPathGuard(makeAliasingDisk().adapter, undefined);
    await expect(guard.assertAllowed('.Obsidian/x')).resolves.toBeUndefined();
    await expect(guard.assertAllowed('.GIT/x')).rejects.toBeInstanceOf(ProtectedPathError);
  });

  it('refuses a spelling only the file system resolves when it reaches an existing entry nobody lists under that name', async () => {
    const guard = guardFor(vaultDisk());
    await expect(guard.assertAllowed(`${UNMODELLED_GIT}/hooks/post-checkout`)).rejects.toBeInstanceOf(ProtectedPathError);
    await expect(guard.assertAllowed(`${UNMODELLED_CONFIG}/plugins/p/main.js`)).rejects.toBeInstanceOf(ProtectedPathError);
    await expect(guard.assertAllowed(`No${SOFT_HYPHEN}tes/a.md`)).rejects.toBeInstanceOf(ProtectedPathError);
  });

  it('the refusal names the path and is the same on every later check', async () => {
    const guard = guardFor(vaultDisk());
    const path = `${UNMODELLED_GIT}/hooks/x`;
    for (let round = 0; round < 3; round++) {
      await expect(guard.assertAllowed(path)).rejects.toThrow(path);
    }
  });

  it('allows a case-only difference from a listed entry (a case-insensitive disk): Notes / notes, README.md / readme.md', async () => {
    const guard = guardFor(vaultDisk());
    await expect(guard.assertAllowed('notes/b.md')).resolves.toBeUndefined();
    await expect(guard.assertAllowed('readme.md')).resolves.toBeUndefined();
  });

  it('allows a composed spelling of a listed decomposed name and the reverse', async () => {
    const disk = vaultDisk();
    disk.addFolder('\u00e9t\u00e9');
    disk.addFolder('Cafe\u0301');
    const guard = guardFor(disk);
    await expect(guard.assertAllowed('e\u0301te\u0301/x.md')).resolves.toBeUndefined();
    await expect(guard.assertAllowed('Caf\u00e9/x.md')).resolves.toBeUndefined();
  });

  it('an empty path has no first segment and is not refused', async () => {
    await expect(guardFor(vaultDisk()).assertAllowed('')).resolves.toBeUndefined();
  });
});

describe('[SPEC:EXCL-ALIAS-5] ProtectedPathGuard keeps the root listing', () => {
  it('after one read, entries it listed cost no call to the disk', async () => {
    const disk = vaultDisk();
    const guard = guardFor(disk);
    await guard.assertAllowed('Notes/a.md');
    const before = { ...disk.calls };
    for (const path of ['Notes/b.md', 'Notes/deep/c.md', '.obsidian/app.json', 'Docs/x.md', 'README.md']) {
      await guard.assertAllowed(path);
    }
    await guard.assertAllowed('Notes/a.md');
    expect(disk.calls).toEqual(before);
  });

  it('reads the listing again when an entry is missing from it, and allows what the new listing shows', async () => {
    const disk = vaultDisk();
    const guard = guardFor(disk);
    await guard.assertAllowed('Notes/a.md');
    expect(disk.calls.list).toBe(1);
    disk.addFolder('Created-later');
    await expect(guard.assertAllowed('Created-later/a.md')).resolves.toBeUndefined();
    expect(disk.calls.list).toBe(2);
    await guard.assertAllowed('Created-later/b.md');
    expect(disk.calls.list).toBe(2);
  });

  it('shares one guard per adapter and configuration folder', () => {
    const disk = vaultDisk();
    expect(protectedPathGuardFor(disk.adapter, CONFIG_DIR)).toBe(protectedPathGuardFor(disk.adapter, CONFIG_DIR));
    expect(protectedPathGuardFor(disk.adapter, CONFIG_DIR)).not.toBe(protectedPathGuardFor(disk.adapter, undefined));
    expect(protectedPathGuardFor(disk.adapter, CONFIG_DIR)).not.toBe(protectedPathGuardFor(vaultDisk().adapter, CONFIG_DIR));
  });
});

describe('[SPEC:EXCL-ALIAS-5] ProtectedPathGuard failure paths and concurrency', () => {
  it('a failing listing fails the check with that error and never allows', async () => {
    const disk = vaultDisk();
    doubles.spyOn(disk.adapter, 'list').mockRejectedValue(new Error('listing boom'));
    const guard = guardFor(disk);
    await expect(guard.assertAllowed(`${UNMODELLED_GIT}/hooks/x`)).rejects.toThrow('listing boom');
    await expect(guard.assertAllowed('Notes/a.md')).rejects.toThrow('listing boom');
  });

  it('a failing existence check fails the check with that error', async () => {
    const disk = vaultDisk();
    doubles.spyOn(disk.adapter, 'exists').mockRejectedValue(new Error('exists boom'));
    await expect(guardFor(disk).assertAllowed('Notes/a.md')).rejects.toThrow('exists boom');
  });

  it('a listing that failed once does not stay failed: the next check reads again', async () => {
    const disk = vaultDisk();
    const list = doubles.spyOn(disk.adapter, 'list').mockRejectedValueOnce(new Error('listing boom'));
    const guard = guardFor(disk);
    await expect(guard.assertAllowed('Notes/a.md')).rejects.toThrow('listing boom');
    await expect(guard.assertAllowed('Notes/a.md')).resolves.toBeUndefined();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('concurrent checks that create Foo and foo are both allowed (neither exists yet)', async () => {
    const guard = guardFor(vaultDisk());
    await expect(Promise.all([guard.assertAllowed('Foo/a.md'), guard.assertAllowed('foo/b.md')])).resolves.toEqual([undefined, undefined]);
  });

  it('concurrent checks of existing entries give each its own answer', async () => {
    const guard = guardFor(vaultDisk());
    const results = await Promise.allSettled([
      guard.assertAllowed('Notes/a.md'),
      guard.assertAllowed('notes/b.md'),
      guard.assertAllowed(`${UNMODELLED_GIT}/hooks/x`),
      guard.assertAllowed('Docs/c.md'),
      guard.assertAllowed('.Obsidian/x'),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'fulfilled', 'rejected']);
  });
});

describe('[SPEC:EXCL-ALIAS-5] LocalAdapter content writes ask the guard first', () => {
  const vault = { configDir: CONFIG_DIR } as unknown as Vault;
  const refused = [
    ['an unmodelled spelling of .git', `${UNMODELLED_GIT}/hooks/post-checkout`],
    ['an unmodelled spelling of the config folder', `${UNMODELLED_CONFIG}/plugins/p/main.js`],
    ['a modelled spelling of the config folder', '.Obsidian/plugins/p/main.js'],
    ['a modelled spelling of .trash', '.Trash/n.md'],
  ] as const;

  function setup(): { disk: AliasingDisk; local: LocalAdapter; snapshot: string } {
    const disk = vaultDisk();
    const local = new LocalAdapter(disk.adapter, vault);
    return { disk, local, snapshot: JSON.stringify([...disk.nodes]) };
  }

  it.each(refused)('atomicWrite to %s is refused and the disk is untouched', async (_label, path) => {
    const { disk, local, snapshot } = setup();
    await expect(local.atomicWrite(path, 'payload')).rejects.toBeInstanceOf(ProtectedPathError);
    expect(disk.mutations).toEqual([]);
    expect(JSON.stringify([...disk.nodes])).toBe(snapshot);
  });

  it.each(refused)('atomicWriteBinary to %s is refused and the disk is untouched', async (_label, path) => {
    const { disk, local, snapshot } = setup();
    await expect(local.atomicWriteBinary(path, new TextEncoder().encode('payload').buffer as ArrayBuffer))
      .rejects.toBeInstanceOf(ProtectedPathError);
    expect(disk.mutations).toEqual([]);
    expect(JSON.stringify([...disk.nodes])).toBe(snapshot);
  });

  it.each(refused)('beginStaging for %s is refused before any block is written', async (_label, path) => {
    const { disk, local, snapshot } = setup();
    await expect(local.beginStaging(path)).rejects.toBeInstanceOf(ProtectedPathError);
    expect(disk.mutations).toEqual([]);
    expect(JSON.stringify([...disk.nodes])).toBe(snapshot);
  });

  it('the exact config folder is written as before (the plugin keeps its own state there)', async () => {
    const { disk, local } = setup();
    await local.atomicWrite('.obsidian/plugins/own/data.json', '{"a":1}');
    expect(disk.contents.get('.obsidian/plugins/own/data.json')).toBe('{"a":1}');
  });

  it('a case-only difference from a listed folder still writes (into the folder the disk resolves it to)', async () => {
    const { disk, local } = setup();
    await local.atomicWrite('notes/b.md', 'b');
    expect(disk.contents.get('Notes/b.md')).toBe('b');
    await local.atomicWriteBinary('readme.md', new TextEncoder().encode('r2').buffer as ArrayBuffer);
    // The replacement of an existing root file is remove -> rename, so the new entry carries the spelling written.
    expect(disk.contents.get(disk.resolve('readme.md'))).toBe('r2');
  });

  it('a staged download into a new top-level folder commits', async () => {
    const { disk, local } = setup();
    const staging = await local.beginStaging('Fresh/big.bin');
    await staging.append(new TextEncoder().encode('abc').buffer as ArrayBuffer);
    await staging.commit(3);
    expect(disk.contents.get('Fresh/big.bin')).toBe('abc');
  });

  it('a LocalAdapter without a vault knows no config folder but still refuses the alias spellings of .git', async () => {
    const disk = vaultDisk();
    const local = new LocalAdapter(disk.adapter);
    await expect(local.atomicWrite('.GIT/hooks/x', 'p')).rejects.toBeInstanceOf(ProtectedPathError);
    await expect(local.atomicWrite(`${UNMODELLED_GIT}/hooks/x`, 'p')).rejects.toBeInstanceOf(ProtectedPathError);
  });
});
