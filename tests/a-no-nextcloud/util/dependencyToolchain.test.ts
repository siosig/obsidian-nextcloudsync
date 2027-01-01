import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { parseAllDocuments } from 'yaml';
import { describe, it, expect } from '../../testkit';
import { compareSemver } from '../../../src/util/version';

const REPO_ROOT = join(__dirname, '../../..');

type Specifiers = Record<string, string>;
type LockSection = Record<string, { specifier: string; version: string }>;

function readText(rel: string): string {
  return readFileSync(join(REPO_ROOT, rel), 'utf8');
}

const pkg = JSON.parse(readText('package.json')) as {
  packageManager: string;
  scripts: Record<string, string>;
  dependencies?: Specifiers;
  devDependencies?: Specifiers;
};

type Lock = {
  packages: Record<string, unknown>;
  patchedDependencies?: Record<string, string>;
  importers: Record<string, { dependencies?: LockSection; devDependencies?: LockSection }>;
};

// pnpm writes the environment lockfile as a leading YAML document; the project lockfile is the one whose root importer lists dependencies.
function readProjectLock(): Lock {
  for (const doc of parseAllDocuments(readText('pnpm-lock.yaml'))) {
    const value = doc.toJS() as Partial<Lock> | null;
    const root = value?.importers?.['.'];
    if (root?.dependencies || root?.devDependencies) {
      return value as Lock;
    }
  }
  throw new Error('pnpm-lock.yaml has no project document with root dependencies');
}

const lock = readProjectLock();

// Resolved version of a root importer dependency, without the peer-dependency suffix.
function lockedVersion(name: string): string | undefined {
  const root = lock.importers['.'];
  const entry = root.dependencies?.[name] ?? root.devDependencies?.[name];
  return entry?.version.split('(')[0];
}

// The "Development toolchain" section of the spec: from its heading up to the next "## " heading.
function toolchainSection(): string {
  const spec = readText('docs/spec.md');
  const start = spec.search(/^## §20\./m);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = spec.slice(start + 1);
  const next = rest.search(/^## /m);
  return next === -1 ? rest : rest.slice(0, next);
}

describe('[SPEC:DEP-1] held dependencies', () => {
  it('[SPEC:DEP-1] the type checker is TypeScript 7 and only the "typescript" name resolves to the 6.0 API package', () => {
    expect(lockedVersion('@typescript/native')).toMatch(/^typescript@7\./);
    expect(lockedVersion('typescript')).toMatch(/^@typescript\/typescript6@6\.0\./);
  });

  it('[SPEC:DEP-1] only the TypeScript 7 package provides the tsc command', () => {
    const commandsOf = (name: string): string[] => {
      const { bin } = JSON.parse(readText(`node_modules/${name}/package.json`)) as { bin: Record<string, string> };
      return Object.keys(bin);
    };
    expect(commandsOf('@typescript/native')).toContain('tsc');
    expect(commandsOf('typescript')).not.toContain('tsc');
  });

  it('[SPEC:DEP-1] the build type-checks the sources and the tests', () => {
    expect(pkg.scripts.typecheck).toBe('tsc -p tsconfig.json && tsc -p tsconfig.test.json');
    expect(pkg.scripts.build).toMatch(/^pnpm typecheck && /);
    const tests = JSON.parse(readText('tsconfig.test.json')) as { include: string[]; exclude: string[] };
    for (const dir of ['a-no-nextcloud', 'b1-nextcloud-headless', 'b4-plain-webdav', 'fixtures', 'testkit']) {
      expect(tests.include).toContain(`tests/${dir}/**/*.ts`);
    }
    // An inherited `exclude` would drop the tests again.
    expect(tests.exclude).toEqual(['node_modules']);
  });

  it('[SPEC:DEP-1] the lockfile resolves a single webdriverio version', () => {
    expect(Object.keys(lock.packages).filter((key) => /^webdriverio@/.test(key))).toHaveLength(1);
  });

  it('[SPEC:DEP-1] manifest.json keeps minAppVersion at 1.13.0', () => {
    const manifest = JSON.parse(readText('manifest.json')) as { minAppVersion: string };
    expect(manifest.minAppVersion).toBe('1.13.0');
  });

  it('[SPEC:DEP-1] every dependency specifier in package.json is a caret range', () => {
    const offenders: string[] = [];
    for (const section of [pkg.dependencies ?? {}, pkg.devDependencies ?? {}]) {
      for (const [name, specifier] of Object.entries(section)) {
        // An alias (`npm:<name>@<range>`) is judged by its range.
        if (!specifier.replace(/^npm:(?:@[^/]+\/)?[^@]+@/, '').startsWith('^')) {
          offenders.push(`${name}@${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('[SPEC:DEP-1] dropped packages are not direct dependencies', () => {
    const dropped = ['tslib', 'mocha', '@types/mocha', 'semver', '@types/semver'];
    const direct = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    expect(
      direct.filter((name) => dropped.includes(name) || name.startsWith('@secretlint/secretlint-rule-')),
    ).toEqual([]);
  });

  it('[SPEC:DEP-1] tsconfig.json does not set importHelpers', () => {
    const tsconfig = JSON.parse(readText('tsconfig.json')) as { compilerOptions: Record<string, unknown> };
    expect(tsconfig.compilerOptions).not.toHaveProperty('importHelpers');
  });
});

describe('[SPEC:DEP-5] toolchain agreement', () => {
  it('[SPEC:DEP-5] packageManager is a pinned pnpm version that the spec toolchain table states', () => {
    const match = /^pnpm@(\d+\.\d+\.\d+)/.exec(pkg.packageManager);
    expect(match).not.toBeNull();
    const pnpmRow = toolchainSection()
      .split('\n')
      .find((line) => line.startsWith('| pnpm |'));
    expect(pnpmRow).toBeDefined();
    expect(pnpmRow).toContain(match![1]);
  });

  it('[SPEC:DEP-5] every node-version in .github/workflows is "26"', () => {
    const dir = join(REPO_ROOT, '.github/workflows');
    const files = readdirSync(dir).filter((f) => f.endsWith('.yml'));
    expect(files.length).toBeGreaterThan(0);
    const found: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(dir, file), 'utf8');
      for (const m of text.matchAll(/node-version:\s*["']?([^\s"']+)["']?/g)) {
        found.push(`${file}:${m[1]}`);
      }
    }
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((entry) => !entry.endsWith(':26'))).toEqual([]);
  });

  it('[SPEC:DEP-5] the runner Dockerfile is based on node:26-bookworm and avoids Corepack', () => {
    const dockerfile = readText('tests/docker/runner/Dockerfile');
    const froms = dockerfile
      .split('\n')
      .filter((line) => /^FROM\s/i.test(line))
      .map((line) => line.trim().split(/\s+/)[1]);
    expect(froms.length).toBeGreaterThan(0);
    for (const image of froms) {
      expect(image).toMatch(/^node:26-bookworm/);
    }
    // Comment lines may explain why Corepack is absent; only instructions are checked.
    const instructions = dockerfile
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    expect(instructions).not.toMatch(/corepack/i);
    expect(instructions).not.toMatch(/pnpm@\d/);
    // The pnpm version must be derived from package.json's packageManager (single source of truth).
    expect(instructions).toMatch(/npm install -g[^\n]*packageManager/);
  });

  it('[SPEC:DEP-5] the @types/node specifier has major 26', () => {
    const specifier = pkg.devDependencies?.['@types/node'] ?? pkg.dependencies?.['@types/node'];
    expect(specifier).toBeDefined();
    expect(/(\d+)\./.exec(specifier!)?.[1]).toBe('26');
  });

  it('[SPEC:DEP-5] the spec toolchain table states Node.js 26', () => {
    const nodeRow = toolchainSection()
      .split('\n')
      .find((line) => line.startsWith('| Node.js |'));
    expect(nodeRow).toBeDefined();
    expect(nodeRow).toMatch(/^\| Node\.js \| \*\*26\*\*/);
  });
});

// Every version of a package in the lockfile, transitive copies included.
function resolvedVersions(name: string): string[] {
  return Object.keys(lock.packages)
    .filter((key) => key.slice(0, key.lastIndexOf('@')) === name)
    .map((key) => key.slice(key.lastIndexOf('@') + 1));
}

// Just enough of the range syntax for the advisory ranges below: "||" alternatives of space-separated comparators.
function satisfies(version: string, range: string): boolean {
  return range.split('||').some((alternative) =>
    alternative
      .trim()
      .split(/\s+/)
      .every((comparator) => {
        const match = /^(>=|<=|>|<)(\d+\.\d+\.\d+)$/.exec(comparator);
        if (!match) throw new Error(`unsupported comparator: ${comparator}`);
        const result = compareSemver(version, match[2]);
        switch (match[1]) {
          case '>=':
            return result >= 0;
          case '<=':
            return result <= 0;
          case '>':
            return result > 0;
          default:
            return result < 0;
        }
      }),
  );
}

// Ranges the advisories declare as affected, merged per package.
const AFFECTED_RANGES: ReadonlyArray<readonly [name: string, range: string]> = [
  ['semver', '>=6.0.0 <6.3.2 || >=7.0.0 <7.8.6'],
  ['tar', '<8.0.2'],
  ['domutils', '>=1.3.0 <=4.0.2'],
  ['parse5', '>=7.0.0 <8.1.1'],
  ['axios', '>=1.0.0 <1.22.0'],
  ['css-what', '>=3.0.0 <8.1.0'],
  ['cross-spawn', '>=7.0.0 <7.1.1'],
  ['minimatch', '>=7.0.0 <=11.0.7'],
  ['glob', '>=13.0.5 <=14.0.5'],
];

describe('[SPEC:DEP-6] versions affected by an advisory stay out of the lockfile', () => {
  it.each(AFFECTED_RANGES)('[SPEC:DEP-6] no resolved %s is in %s', (name, range) => {
    const versions = resolvedVersions(name);
    expect(versions.length).toBeGreaterThan(0);
    expect(versions.filter((version) => satisfies(version, range))).toEqual([]);
  });

  it('[SPEC:DEP-6] no glob 9.x to 13.x is left to run on minimatch 11', () => {
    expect(resolvedVersions('glob').filter((version) => satisfies(version, '>=9.0.0 <14.0.0'))).toEqual([]);
  });

  it('[SPEC:DEP-6] eslint-plugin-json-schema-validator uses the named minimatch export', () => {
    const versions = resolvedVersions('eslint-plugin-json-schema-validator');
    expect(versions.filter((version) => satisfies(version, '<5.3.2'))).toEqual([]);
  });

  it('[SPEC:DEP-6] domutils 4 is patched', () => {
    expect(Object.keys(lock.patchedDependencies ?? {})).toContain('domutils@4');
  });
});
