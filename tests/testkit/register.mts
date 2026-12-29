// Module hooks for the test child processes (passed with --import, before the layer setup):
// TypeScript files are served as the CommonJS the runner has already built into TESTKIT_OUT,
// extensionless relative specifiers resolve to .ts files, and registered aliases win.
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT: string = resolve(import.meta.dirname, '../..');
const INLINE_MAP = '//# sourceMappingURL=data:application/json;base64,';

// Shared with the testkit doubles, which fill both maps.
const state = { aliases: new Map<string, string>(), modules: new Map<string, unknown>() };
(globalThis as typeof globalThis & { __testkitModules: typeof state }).__testkitModules = state;

function findTypeScript(specifier: string, parentURL: string): string | undefined {
  const base = resolve(dirname(fileURLToPath(parentURL)), specifier);
  return [base, `${base}.ts`, `${base}/index.ts`].find((path) => path.endsWith('.ts') && existsSync(path));
}

// The built file lives outside the repository, so the relative path in its source map would
// point nowhere once the code runs under the URL of the original file.
function pointMapAt(code: string, url: string): string {
  const start = code.lastIndexOf(INLINE_MAP);
  if (start < 0) return code;
  const encoded = code.slice(start + INLINE_MAP.length).trim();
  const map = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as Record<string, unknown>;
  const fixed = Buffer.from(JSON.stringify({ ...map, sources: [url] })).toString('base64');
  return `${code.slice(0, start)}${INLINE_MAP}${fixed}\n`;
}

function builtSource(url: string): string {
  const out = process.env.TESTKIT_OUT;
  if (!out) throw new Error('TESTKIT_OUT is not set: start the tests with tests/testkit/run.mts');
  const built = relative(ROOT, fileURLToPath(url)).replace(/\.ts$/, '.js');
  return pointMapAt(readFileSync(resolve(out, built), 'utf8'), url);
}

// A test that exits its own process with status 0 drops the results not yet reported, and the
// run would still pass. Any explicit exit is therefore turned into a failed test process.
const exit = process.exit.bind(process);
process.exit = (code?: number | string | null): never => {
  process.stderr.write(`process.exit(${code ?? ''}) called in a test process\n${new Error().stack}\n`);
  return exit(Number(code) || 1);
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    const alias = state.aliases.get(specifier);
    if (alias) return { url: pathToFileURL(alias).href, format: 'commonjs', shortCircuit: true };
    const parent = context.parentURL;
    if (specifier.startsWith('.') && parent?.startsWith('file:') && !parent.includes('/node_modules/')) {
      const found = findTypeScript(specifier, parent);
      if (found) return { url: pathToFileURL(found).href, format: 'commonjs', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.endsWith('.ts') && !url.includes('/node_modules/')) {
      return { format: 'commonjs', shortCircuit: true, source: builtSource(url) };
    }
    return nextLoad(url, context);
  },
});
