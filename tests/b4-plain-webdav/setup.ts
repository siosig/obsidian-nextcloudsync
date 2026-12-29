// b-4 setup: the Node-side browser primitives b-1 needs, kept separate so the two live layers run independently.
import { DOMParser } from '@xmldom/xmldom';
import { resolve } from 'path';
import { doubles } from '../testkit';

doubles.alias('obsidian', resolve(__dirname, '../fixtures/liveObsidian.ts'));

// The WebDAV clients parse multistatus XML with `new DOMParser()`, which the Node environment lacks.
(globalThis as unknown as { DOMParser: unknown }).DOMParser = DOMParser;

// Source uses window.setTimeout (obsidianmd prefer-window-timers), including the read-only retry path.
(globalThis as unknown as { window: typeof globalThis }).window = globalThis;
