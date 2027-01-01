// Runs tests/testkit/run.mts on fixture files in a child process.
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';

export const ROOT = resolve(__dirname, '../../..');

export interface RunnerResult {
  status: number;
  output: string;
}

export function spawnRunner(glob: string, args: string[] = [], env: Record<string, string> = {}): Promise<RunnerResult> {
  // With NODE_TEST_CONTEXT left in place, the nested run() skips its tests.
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  const command = ['tests/testkit/run.mts', 'a', '--glob', `tests/testkit/fixtures/${glob}`, ...args];
  return new Promise((done) => {
    execFile(process.execPath, command, { cwd: ROOT, env: childEnv, timeout: 45000 }, (error, stdout, stderr) => {
      const status = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
      done({ status, output: `${stdout}${stderr}` });
    });
  });
}
