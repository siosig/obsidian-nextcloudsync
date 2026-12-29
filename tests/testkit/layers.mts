// Test layers run by tests/testkit/run.mts. Paths are relative to the repository root.
export interface Layer {
  glob: string;
  setup: string;
  timeoutMs: number;
  concurrency: number | true;
}

export const LAYERS: Record<'a' | 'b1' | 'b4', Layer> = {
  a: {
    glob: 'tests/a-no-nextcloud/**/*.test.ts',
    setup: 'tests/a-no-nextcloud/support/setup.ts',
    timeoutMs: 5000,
    concurrency: true,
  },
  b1: {
    glob: 'tests/b1-nextcloud-headless/**/*.b1.test.ts',
    setup: 'tests/b1-nextcloud-headless/setup.ts',
    timeoutMs: 60000,
    concurrency: true,
  },
  b4: {
    glob: 'tests/b4-plain-webdav/**/*.b4.test.ts',
    setup: 'tests/b4-plain-webdav/setup.ts',
    timeoutMs: 60000,
    concurrency: 1,
  },
};
