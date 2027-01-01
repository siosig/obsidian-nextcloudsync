import { DOMParser } from '@xmldom/xmldom';
import { resolve } from 'path';
import { doubles } from '../testkit';

doubles.alias('obsidian', resolve(__dirname, '../fixtures/liveObsidian.ts'));

// The Node environment has no DOMParser; polyfill it from @xmldom/xmldom for NextcloudClient.
(globalThis as unknown as { DOMParser: unknown }).DOMParser = DOMParser;

// Source uses window.setTimeout (prefer-window-timers); alias window to the Node global.
(globalThis as unknown as { window: typeof globalThis }).window = globalThis;
