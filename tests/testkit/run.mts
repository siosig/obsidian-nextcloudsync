// Test runner on top of node:test.
// Usage: node tests/testkit/run.mts <a|b1|b4> [--only <substring>] [--skip <substring>]
//        [--concurrency <n>] [--list <output file>] [--glob <pattern>]
import { globSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { run } from 'node:test';
import { pathToFileURL } from 'node:url';
import { inspect, parseArgs } from 'node:util';
import { buildSync } from 'esbuild';
import { LAYERS, type Layer } from './layers.mts';

const ROOT: string = resolve(import.meta.dirname, '../..');
const TESTS: string = join(ROOT, 'tests');
const SOURCES: string[] = [
  'src/**/*.ts',
  'tests/{a-no-nextcloud,b1-nextcloud-headless,b4-plain-webdav,fixtures,testkit}/**/*.ts',
];
const SUMMARY = /^(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) [\d.]+$/;
const USAGE = 'usage: run.mts <a|b1|b4> [--only <s>] [--skip <s>] [--concurrency <n>] [--list <file>] [--glob <pattern>]';

interface Options {
  layer: Layer;
  only?: string;
  skip?: string;
  concurrency: number | true;
  list?: string;
  glob?: string;
}

interface TestEvent {
  name: string;
  nesting: number;
  file?: string;
  entryFile?: string;
  skip?: boolean | string;
  todo?: boolean | string;
  details: { type?: string; error?: Error & { cause?: unknown; failureType?: string } };
}

interface Entry {
  file: string;
  name: string;
  skipped: boolean;
}

interface Report {
  passed: number;
  failed: number;
  skipped: number;
  // Every reason to exit with 1, including the failed tests.
  problems: number;
  // Keyed by the absolute path of the test file.
  entries: Map<string, Entry[]>;
  names: Map<string, string[]>;
  stderr: Map<string, string>;
  // Files that already have a file-level failure, so "no tests" is not reported again.
  broken: Set<string>;
}

function readOptions(args: string[]): Options {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      only: { type: 'string' },
      skip: { type: 'string' },
      concurrency: { type: 'string' },
      list: { type: 'string' },
      glob: { type: 'string' },
    },
  });
  const [name, ...rest] = positionals;
  if (rest.length > 0 || !(name === 'a' || name === 'b1' || name === 'b4')) throw new Error(USAGE);
  const layer = LAYERS[name];
  const concurrency = values.concurrency === undefined ? layer.concurrency : Number(values.concurrency);
  if (concurrency !== true && !(Number.isInteger(concurrency) && concurrency > 0)) {
    throw new Error(`--concurrency must be a positive integer: ${values.concurrency}`);
  }
  return { ...values, layer, concurrency };
}

function targetFiles({ layer, glob, only, skip }: Options): string[] {
  return globSync(glob ?? layer.glob, { cwd: ROOT })
    .map((path) => relative(ROOT, resolve(ROOT, path)))
    .filter((path) => (only === undefined || path.includes(only)) && (skip === undefined || !path.includes(skip)))
    .sort()
    .map((path) => join(ROOT, path));
}

function createOutputDirectory(abort: AbortController): string {
  const out = mkdtempSync(join(tmpdir(), 'testkit-'));
  const remove = (): void => rmSync(out, { recursive: true, force: true });
  process.on('exit', remove);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => {
      abort.abort(); // kills the test processes
      process.exit(1);
    });
  }
  return out;
}

// Synchronous, so that a signal is handled only after nothing writes into outdir any more.
function compile(outdir: string): void {
  buildSync({
    entryPoints: globSync(SOURCES, { cwd: ROOT }),
    absWorkingDir: ROOT,
    outdir,
    outbase: ROOT,
    format: 'cjs',
    platform: 'node',
    target: 'node26',
    sourcemap: 'inline',
    tsconfig: 'tsconfig.json',
    logLevel: 'warning',
  });
}

function describeError(error: unknown): string {
  const cause = (error as { cause?: unknown } | undefined)?.cause ?? error;
  return typeof cause === 'string' ? cause : inspect(cause);
}

function fail(report: Report, file: string | undefined, title: string, cause: string): void {
  report.problems += 1;
  const where = file ? relative(ROOT, file) : '(unknown file)';
  process.stdout.write(`\nFAIL ${where} > ${title}\n${cause.replace(/^/gm, '    ')}\n`);
}

// Events without entryFile stand for a whole file: its process failed, or it has no tests.
function onFileResult(report: Report, event: TestEvent, passed: boolean): void {
  if (passed) return; // a file without tests is caught once the run is over
  const file = resolve(ROOT, event.name);
  report.broken.add(file);
  const output = report.stderr.get(file) ?? '';
  fail(report, file, 'test process failed', `${describeError(event.details.error)}\n${output}`.trimEnd());
}

function onResult(report: Report, event: TestEvent, passed: boolean): void {
  const file = event.entryFile;
  if (file === undefined) return onFileResult(report, event, passed);
  const title = (report.names.get(file) ?? []).slice(0, event.nesting + 1).join(' ') || event.name;
  if (event.details.type === 'suite') {
    // A suite that only failed because of its tests is already reported through them.
    const own = !passed && event.details.error?.failureType !== 'subtestsFailed';
    if (own) fail(report, file, title, describeError(event.details.error));
    return;
  }
  const skipped = event.skip !== undefined || event.todo !== undefined;
  const entries = report.entries.get(file) ?? [];
  entries.push({ file: relative(TESTS, file), name: title, skipped });
  report.entries.set(file, entries);
  if (skipped) report.skipped += 1;
  else if (passed) report.passed += 1;
  else {
    report.failed += 1;
    fail(report, file, title, describeError(event.details.error));
  }
}

async function execute(files: string[], options: Options, abort: AbortController): Promise<Report> {
  const report: Report = {
    passed: 0, failed: 0, skipped: 0, problems: 0,
    entries: new Map(), names: new Map(), stderr: new Map(), broken: new Set(),
  };
  const imported = (path: string): string => pathToFileURL(path).href;
  const stream = run({
    files,
    concurrency: options.concurrency,
    signal: abort.signal,
    execArgv: [
      '--enable-source-maps',
      '--import', imported(join(ROOT, 'tests/testkit/register.mts')),
      '--import', imported(join(ROOT, options.layer.setup)),
    ],
  });
  stream.on('test:start', (event: TestEvent) => {
    if (event.entryFile === undefined) return;
    const stack = report.names.get(event.entryFile) ?? [];
    stack.length = event.nesting;
    stack.push(event.name);
    report.names.set(event.entryFile, stack);
  });
  stream.on('test:pass', (event: TestEvent) => onResult(report, event, true));
  stream.on('test:fail', (event: TestEvent) => onResult(report, event, false));
  stream.on('test:diagnostic', (event: { message: string; file?: string }) => {
    if (!SUMMARY.test(event.message)) fail(report, event.file, 'diagnostic', event.message);
  });
  stream.on('test:stdout', (event: { message: string }) => process.stdout.write(event.message));
  stream.on('test:stderr', (event: { message: string; file: string }) => {
    const file = resolve(ROOT, event.file);
    report.stderr.set(file, (report.stderr.get(file) ?? '') + event.message);
    process.stderr.write(event.message);
  });
  await new Promise<void>((done, reject) => stream.on('end', done).on('error', reject).resume());
  return report;
}

async function main(): Promise<number> {
  const options = readOptions(process.argv.slice(2));
  const files = targetFiles(options);
  if (files.length === 0) {
    process.stdout.write('FAIL no test files matched\ntests 0, passed 0, failed 0, skipped 0, files 0\n');
    return 1;
  }
  const abort = new AbortController();
  const out = createOutputDirectory(abort);
  compile(out);
  process.env.TESTKIT_OUT = out;
  process.env.TESTKIT_TIMEOUT_MS = String(options.layer.timeoutMs);
  const report = await execute(files, options, abort);
  for (const file of files) {
    if (!report.entries.has(file) && !report.broken.has(file)) fail(report, file, 'no tests', 'the file has no tests');
  }
  if (options.list !== undefined) {
    const list = files.flatMap((file) => report.entries.get(file) ?? []);
    writeFileSync(options.list, `${JSON.stringify(list, null, 1)}\n`);
  }
  const { passed, failed, skipped } = report;
  process.stdout.write(
    `\ntests ${passed + failed + skipped}, passed ${passed}, failed ${failed}, skipped ${skipped}, files ${files.length}\n`,
  );
  return report.problems === 0 ? 0 : 1;
}

process.exitCode = await main();
