// Setup shared by the two conflict matrix drivers.
import { beforeAll, afterAll } from '../../testkit';
import type { LiveEnv } from './env';
import { setupWorkspace, type LiveWorkspace } from './workspace';
import { cleanupWorkspace, IsolatedWorkspace } from './isolation';
import { NextcloudClient } from '../../../src/network/NextcloudClient';

// Registers the hooks that create and remove the suite's isolated workspace. Read the fields only inside tests.
export function useSuiteWorkspace(getEnv: () => LiveEnv): LiveWorkspace {
  let ws: IsolatedWorkspace;
  let baseClient: NextcloudClient;

  beforeAll(async () => {
    const s = await setupWorkspace(getEnv());
    ws = s.ws;
    baseClient = s.client;
  });
  afterAll(async () => {
    if (baseClient && ws) await cleanupWorkspace(baseClient, ws);
  });

  return {
    get ws() { return ws; },
    get client() { return baseClient; },
  };
}
