// Single-file operations over the request ceiling (docs/spec.md §9.4b): Compare, a manual pull (and a forced resolution to the
// remote) and a version restore. Over the ceiling nothing is fetched in one request: Compare reads no body and says so, a pull and a
// restore write the file block by block through the real RangedDownloader and record the SHA-256 they received, and a server that
// cannot be ranged or a file that changes during the transfer is an error the user sees (not a skip). None of these is counted as a
// skip of the sync or followed by a count notice. At or under the ceiling, and with the ceiling at 0, every path is unchanged.
//
// ResolutionService and VersionService are built directly (as in resolutionService.test.ts and sessionModules.test.ts) over the shared
// range-capable fake server and staging of rangedWorld.ts. The range-support probe is a fake whose verdict each test chooses; the
// server modes and faults of the world break the answers the real downloader reads.
import { describe, it, expect, doubles } from '../../testkit';
import { ResolutionService } from '../../../src/sync/resolution/ResolutionService';
import type { ResolutionDeps } from '../../../src/sync/resolution/ResolutionService';
import { VersionService } from '../../../src/sync/versions/VersionService';
import type { VersionDeps } from '../../../src/sync/versions/VersionService';
import { RangedDownloader, RangedIntegrityError } from '../../../src/sync/transfer/RangedDownloader';
import type { RangeSupportProbe } from '../../../src/sync/transfer/RangeSupport';
import { SyncJournal } from '../../../src/sync/session/SyncJournal';
import type { MergeBaseRecorder } from '../../../src/sync/session/MergeBaseRecorder';
import type { TransferService } from '../../../src/sync/transfer/TransferService';
import type { IUploadStrategy } from '../../../src/sync/upload/IUploadStrategy';
import type { IWebDAVClient } from '../../../src/network/IWebDAVClient';
import { NetworkError } from '../../../src/types';
import type {
  FileState, FileVersion, NextcloudFeatures, RangeSupportVerdict, RangeUnsupportedReason, RemoteFileInfo,
} from '../../../src/types';
import { exceedsRequestCeiling } from '../../../src/util/limits';
import { sha256 } from '../../../src/util/hash';
import { AT, CEILING_MB, OVER, buildRangedWorld } from '../support/rangedWorld';
import type { RangeFault, RangedWorld, RangedWorldInput, ServerMode } from '../support/rangedWorld';

const enc = new TextEncoder();
const hashOf = (s: string): Promise<string> => sha256(enc.encode(s).buffer as ArrayBuffer);

const BIG = 'big.md';
const LOCAL_BODY = 'local body';
/** 3000 bytes that differ from OVER: what a version restore puts on the server, and what a remote that changes mid-transfer becomes. */
const RESTORED = 'v'.repeat(3000);
const CHANGED = 'c'.repeat(3000);
// floor(0.001 x 1048576) = 1048 bytes is the ceiling and the block: a 3000-byte file is three blocks.
const OVER_RANGES = ['bytes=0-1047', 'bytes=1048-2095', 'bytes=2096-2999'];
// What the pass-through of the local write port is replaced by, so that the origin of the staged mtime is visible.
const WRITE_MTIME = 4242;
const REMOTE_CTIME_MS = 1_700_000_000_000;

const NEXTCLOUD = { isNextcloud: true, hasAccountDav: true } as NextcloudFeatures;
const VERSION: FileVersion = { versionId: 'v1', href: '/versions/fid-big.md/v1', lastModified: 1, size: 3000 };

const cannotDownload = (path: string, reason: string): string =>
  `Cannot download ${path} in parts (${reason}). Set "Maximum request size (MB)" to 0 to download it in one request (this can crash the app on mobile).`;
const changedDuringDownload = (path: string): string => `The remote file changed during the download: ${path}. Try again.`;
const previewNotice = (path: string, shownMB: string, limitMB: string): string =>
  `⚠️ File too large to preview: ${path} (${shownMB} MB > ${limitMB} MB request size limit)`;

/** Every way the probe or the server can say "this cannot be fetched in parts", with the reason the user is shown. */
const UNSUPPORTED_BY_VERDICT: Array<[string, RangeSupportVerdict, string]> = [
  ['the verdict says the server answers a range with the whole body', { kind: 'unsupported', reason: 'no-partial-response' }, 'no-partial-response'],
  ['the verdict says the Content-Range is wrong', { kind: 'unsupported', reason: 'content-range-mismatch' }, 'content-range-mismatch'],
  ['the verdict says the body is re-encoded', { kind: 'unsupported', reason: 'content-encoding' }, 'content-encoding'],
  ['the verdict says If-Match fails on an unchanged ETag', { kind: 'unsupported', reason: 'if-match-mismatch' }, 'if-match-mismatch'],
  ['the verdict cannot be decided', { kind: 'unknown' }, 'unknown'],
];
const SERVER_MODES: Array<[ServerMode, RangeUnsupportedReason]> = [
  ['ignore-range', 'no-partial-response'],
  ['content-encoding', 'content-encoding'],
  ['bad-content-range', 'content-range-mismatch'],
  ['stale-412', 'if-match-mismatch'],
];
/** Faults on the second block that mean "the remote file is not the one the transfer began with". */
const REMOTE_CHANGED_FAULTS: Array<[string, RangeFault]> = [
  ['the file changes after the first block', { atBlock: 1, kind: 'change-remote', body: CHANGED }],
  ['the file is gone (404)', { atBlock: 1, kind: 'status', status: 404 }],
  ['the range is no longer satisfiable (416)', { atBlock: 1, kind: 'status', status: 416 }],
  ['the total length changes', { atBlock: 1, kind: 'total-mismatch' }],
];

interface Opts {
  /** The remote body of BIG; defaults to OVER (3000 bytes, over the ceiling). */
  remoteBody?: string;
  /** What `client.restoreVersion` leaves on the server; defaults to RESTORED. */
  restoredBody?: string;
  /** What the fake probe answers; defaults to supported. */
  verdict?: RangeSupportVerdict;
  /** The live `maxRequestSizeMB`; defaults to CEILING_MB (0.001). */
  ceilingMB?: number;
  /** The "Maximum file size" guard of the transfer service says the remote is too large. */
  oversize?: boolean;
  /** Passed to the world: noChecksum, weakEtag, serverMode, faults. */
  world?: Pick<RangedWorldInput, 'noChecksum' | 'weakEtag' | 'serverMode' | 'faults'>;
}

/** A probe whose verdict is fixed; the real RangedDownloader reads it and reports a server it caught out through markUnsupported. */
function fakeProbe(verdict: RangeSupportVerdict) {
  return {
    verdict: doubles.fn<Promise<RangeSupportVerdict>, [IWebDAVClient, number]>(async () => verdict),
    markUnsupported: doubles.fn<void, [IWebDAVClient, RangeUnsupportedReason]>(),
  };
}

async function build(o: Opts = {}) {
  const ceiling = o.ceilingMB ?? CEILING_MB;
  const world = await buildRangedWorld({
    vault: [[BIG, LOCAL_BODY]],
    remote: [[BIG, o.remoteBody ?? OVER]],
    state: [{ path: BIG, body: LOCAL_BODY }],
    ...o.world,
  });
  const probe = fakeProbe(o.verdict ?? { kind: 'supported' });
  const ranged = new RangedDownloader({
    probe: probe as unknown as RangeSupportProbe,
    localAdapter: { beginStaging: world.localAdapter.beginStaging },
  });

  // A restore leaves the restored body on the server; the ETag of the fake server follows the content.
  const restoreVersion = doubles.fn(async (_version: FileVersion, _fileId: string): Promise<void> => {
    world.remote.set(BIG, { body: o.restoredBody ?? RESTORED, mtime: 5_000 });
  });
  const client = { ...world.client, restoreVersion } as unknown as IWebDAVClient;

  const history = doubles.fn();
  const journal = new SyncJournal({ historyStore: { record: history } });
  const recordCeilingSkip = doubles.spyOn(journal, 'recordCeilingSkip');
  const recordOversizeSkip = doubles.spyOn(journal, 'recordOversizeSkip');
  const recordError = doubles.spyOn(journal, 'recordError');
  const save = doubles.spyOn(world.stateDB, 'save');
  const notices: string[] = [];
  const localWrite = { mtimeFor: doubles.fn((_path: string, _remoteMtime: number | undefined) => WRITE_MTIME), written: doubles.fn() };

  const deps: ResolutionDeps = {
    localAdapter: world.localAdapter as unknown as ResolutionDeps['localAdapter'],
    stateDB: world.stateDB,
    localWrite,
    historyStore: { save: async () => undefined },
    journal,
    mergeBase: { record: doubles.fn(), drop: doubles.fn() } as unknown as MergeBaseRecorder,
    // isRemoteOverRequestCeiling mirrors TransferService, so a service that asks it and one that asks the limits helper agree.
    transfer: {
      isRemoteOverSizeLimit: () => o.oversize === true,
      isRemoteOverRequestCeiling: (r: RemoteFileInfo) => exceedsRequestCeiling(r.size, ceiling),
      acquireLock: async () => null,
      releaseLock: async () => undefined,
    } as unknown as TransferService,
    autoMergeFileTypes: () => ['md'],
    maxFileSizeMB: () => 100,
    maxRequestSizeMB: () => ceiling,
    ranged,
    notify: (message: string) => { notices.push(message); },
  };
  const service = new ResolutionService(deps);

  const versionService = new VersionService({
    localAdapter: world.localAdapter as unknown as VersionDeps['localAdapter'],
    stateDB: world.stateDB,
    maxRequestSizeMB: () => ceiling,
    ranged,
  });

  const uploadStrategy = { upload: doubles.fn() } as unknown as IUploadStrategy;
  return {
    world, client, service, versionService, probe, restoreVersion, history, save, notices, localWrite,
    recordCeilingSkip, recordOversizeSkip, recordError, conn: { client, uploadStrategy },
  };
}

type Harness = Awaited<ReturnType<typeof build>>;

const stateOf = (h: Harness): FileState | undefined => h.world.stateDB.getFile(BIG);
const rangesOf = (w: RangedWorld): Array<string | undefined> => w.requests.filter(r => r.kind === 'RANGE').map(r => r.range);
const countOf = (w: RangedWorld, kind: 'GET' | 'RANGE' | 'PUT' | 'CHUNK'): number => w.requests.filter(r => r.kind === kind).length;

/** The local file and its tracked state as they are now, to compare with after an operation that must leave them alone. */
function snapshotOf(h: Harness): { body: string | undefined; state: string } {
  return { body: h.world.vault.get(BIG)?.body, state: JSON.stringify(stateOf(h)) };
}

/** A failed single-file operation changed nothing: not the file, not the state, no history, no staging file left behind. */
function expectLeftAlone(h: Harness, before: { body: string | undefined; state: string }): void {
  expect(snapshotOf(h)).toEqual(before);
  expect(h.history).not.toHaveBeenCalled();
  expect(h.save).not.toHaveBeenCalled();
  expect(h.localWrite.written).not.toHaveBeenCalled();
  expect(h.world.stagingLeft()).toEqual([]);
}

/** Single-file operations are not part of a sync session: no skip, no error entry, no count notice. */
function expectNotCounted(h: Harness): void {
  expect(h.recordCeilingSkip).not.toHaveBeenCalled();
  expect(h.recordOversizeSkip).not.toHaveBeenCalled();
  expect(h.recordError).not.toHaveBeenCalled();
  expect(h.notices.filter(n => n.startsWith('⚠️ Skipped'))).toEqual([]);
}

async function expectRejectsWith(promise: Promise<unknown>, message: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ message });
}

describe('[SPEC:RQC-19] Compare of a file over the request ceiling', () => {
  it('[SPEC:RQC-19] fetches no body and shows the preview notice, with no remote text and no diff', async () => {
    const h = await build();
    const before = snapshotOf(h);

    const r = await h.service.compareWithRemote(h.client, BIG);

    // 3000 bytes is 0.0029 MB, which shows as 0.0 to one decimal place.
    expect(h.notices).toEqual([previewNotice(BIG, '0.0', '0.001')]);
    expect(r).toMatchObject({
      state: 'ok', remoteExists: true, remoteText: null, diffAvailable: false, remoteSize: 3000,
      remoteChecksum: await hashOf(OVER), checksumMatch: false, localExists: true, localText: LOCAL_BODY,
    });
    // Neither a whole-body GET nor a range request went out, and nothing was written.
    expect(h.world.requests).toEqual([]);
    expect(h.world.client.downloadFile).not.toHaveBeenCalled();
    expect(h.world.client.getRange).not.toHaveBeenCalled();
    expect(snapshotOf(h)).toEqual(before);
    expect(h.history).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
    expectNotCounted(h);
  });

  it.each<[number, number, string]>([
    [2_621_440, 0.001, '2.5'],
    [3_145_728, 0.002, '3.0'],
  ])('[SPEC:RQC-19] names the size to one decimal place and the live limit (%i bytes, limit %s MB)', async (size, limitMB, shown) => {
    const h = await build({ ceilingMB: limitMB });
    const download = doubles.fn(async (): Promise<ArrayBuffer> => { throw new Error('the body must not be fetched'); });
    const client = {
      getFiles: async () => [{ path: BIG, fileId: 'fid', checksum: null, etag: '"e"', size, lastModified: 2000 }],
      downloadFile: download,
    } as unknown as IWebDAVClient;

    const r = await h.service.compareWithRemote(client, BIG);

    expect(h.notices).toEqual([previewNotice(BIG, shown, String(limitMB))]);
    expect(r).toMatchObject({ state: 'ok', remoteText: null, diffAvailable: false, remoteSize: size, remoteChecksum: null });
    expect(download).not.toHaveBeenCalled();
  });

  it('[SPEC:RQC-19] keeps the "Maximum file size" guard first: its own notice is shown and the ceiling notice is not', async () => {
    const h = await build({ oversize: true });

    const r = await h.service.compareWithRemote(h.client, BIG);

    expect(h.notices).toEqual(['⚠️ File too large to preview: big.md (0.0 MB > 100 MB)']);
    expect(r).toMatchObject({ remoteText: null, diffAvailable: false });
    expect(h.world.requests).toEqual([]);
  });

  it('[SPEC:RQC-19] fetches the body of a file exactly at the ceiling (1048 bytes is not over it) and shows no notice', async () => {
    const h = await build({ remoteBody: AT });

    const r = await h.service.compareWithRemote(h.client, BIG);

    expect(h.notices).toEqual([]);
    expect(r).toMatchObject({ state: 'ok', remoteText: AT, diffAvailable: true, checksumMatch: false, remoteChecksum: await hashOf(AT) });
    expect(h.world.requests.map(q => q.kind)).toEqual(['GET']);
  });

  it('[SPEC:RQC-19] fetches the body of a file over the ceiling when the ceiling is 0 (no ceiling), and shows no notice', async () => {
    const h = await build({ ceilingMB: 0 });

    const r = await h.service.compareWithRemote(h.client, BIG);

    expect(h.notices).toEqual([]);
    expect(r).toMatchObject({ state: 'ok', remoteText: OVER, diffAvailable: true });
    expect(h.world.requests.map(q => q.kind)).toEqual(['GET']);
    expect(h.world.client.getRange).not.toHaveBeenCalled();
  });
});

describe('[SPEC:RQC-19] manual pull of a file over the request ceiling', () => {
  it('[SPEC:RQC-19] writes the file in ranges, with the received SHA-256 as the local hash and the listed checksum as the remote id', async () => {
    const h = await build();
    const received = await hashOf(OVER);

    await h.service.pullRemoteToLocal(h.client, BIG);

    expect(rangesOf(h.world)).toEqual(OVER_RANGES);
    expect(countOf(h.world, 'GET')).toBe(0);
    expect(h.world.client.downloadFile).not.toHaveBeenCalled();
    // Every block is conditional on the ETag the listing reported.
    const etag = (await h.world.client.statFile(BIG))?.etag;
    expect(h.world.requests.filter(q => q.kind === 'RANGE').map(q => q.ifMatch)).toEqual([etag, etag, etag]);

    expect(h.world.vault.get(BIG)?.body).toBe(OVER);
    expect(h.world.stagingLeft()).toEqual([]);
    expect(stateOf(h)).toMatchObject({
      localHash: received, remoteId: received, idType: 'sha256', size: 3000, localSize: 3000,
      remoteFileId: `fid-${BIG}`, isConflicted: false,
    });
    expect(h.save).toHaveBeenCalled();
    expect(h.history).toHaveBeenCalledWith(
      BIG, 'downloaded', expect.any(Number), undefined,
      expect.objectContaining({ localHash: received, remoteId: received, remoteIdType: 'sha256', remoteSize: 3000 }),
      expect.any(Number),
    );
    expect(h.localWrite.written).toHaveBeenCalledWith(BIG);
  });

  it('[SPEC:RQC-19] uses the received SHA-256 as the remote id when the listing carries no checksum', async () => {
    const h = await build({ world: { noChecksum: true } });
    const received = await hashOf(OVER);

    await h.service.pullRemoteToLocal(h.client, BIG);

    expect(rangesOf(h.world)).toEqual(OVER_RANGES);
    expect(stateOf(h)).toMatchObject({ localHash: received, remoteId: received, idType: 'sha256' });
  });

  it('[SPEC:RQC-19] stages with the mtime of the local write port and the creation time of the full-body path', async () => {
    const h = await build();
    // The listing of the fake server carries no creation time; the file has none locally, so the remote one is used.
    const client = {
      ...h.client,
      getFiles: async () => (await h.world.client.getFiles()).map(i => ({ ...i, creationTime: REMOTE_CTIME_MS })),
    } as unknown as IWebDAVClient;

    await h.service.pullRemoteToLocal(client, BIG);

    expect(h.localWrite.mtimeFor).toHaveBeenCalledWith(BIG, expect.any(Number));
    expect(h.world.localAdapter.beginStaging).toHaveBeenCalledWith(BIG, WRITE_MTIME, REMOTE_CTIME_MS);
    expect(h.world.vault.get(BIG)).toMatchObject({ body: OVER, mtime: WRITE_MTIME });
  });

  it('[SPEC:RQC-19] a forced resolution to the remote without a snapshot goes through the same ranged pull', async () => {
    const h = await build();
    const received = await hashOf(OVER);

    await h.service.applyCleanRemote(h.conn, BIG);

    expect(rangesOf(h.world)).toEqual(OVER_RANGES);
    expect(countOf(h.world, 'GET')).toBe(0);
    expect(h.world.vault.get(BIG)?.body).toBe(OVER);
    expect(stateOf(h)).toMatchObject({ localHash: received, remoteId: received, isConflicted: false });
    expect(h.conn.uploadStrategy.upload).not.toHaveBeenCalled();
  });

  it.each(UNSUPPORTED_BY_VERDICT)('[SPEC:RQC-19] throws the unsupported error and changes nothing when %s', async (_why, verdict, reason) => {
    const h = await build({ verdict });
    const before = snapshotOf(h);

    await expectRejectsWith(h.service.pullRemoteToLocal(h.client, BIG), cannotDownload(BIG, reason));

    // No byte of the file was asked for: no range, no whole-body GET, no staging file.
    expect(h.world.requests).toEqual([]);
    expect(h.world.localAdapter.beginStaging).not.toHaveBeenCalled();
    expectLeftAlone(h, before);
    expectNotCounted(h);
  });

  it('[SPEC:RQC-19] throws the unsupported error for a file that has only a weak ETag', async () => {
    const h = await build({ world: { weakEtag: true } });
    const before = snapshotOf(h);

    await expectRejectsWith(h.service.pullRemoteToLocal(h.client, BIG), cannotDownload(BIG, 'weak-etag'));

    expect(h.world.requests).toEqual([]);
    expect(h.probe.verdict).not.toHaveBeenCalled();
    expectLeftAlone(h, before);
    expectNotCounted(h);
  });

  it.each(SERVER_MODES)('[SPEC:RQC-19] throws the unsupported error and reports the server to the probe when it answers as %s', async (mode, reason) => {
    const h = await build({ world: { serverMode: mode } });
    const before = snapshotOf(h);

    await expectRejectsWith(h.service.pullRemoteToLocal(h.client, BIG), cannotDownload(BIG, reason));

    expect(h.probe.markUnsupported).toHaveBeenCalledTimes(1);
    expect(h.probe.markUnsupported).toHaveBeenCalledWith(h.client, reason);
    expect(countOf(h.world, 'GET')).toBe(0);
    expectLeftAlone(h, before);
    expectNotCounted(h);
  });

  it.each(REMOTE_CHANGED_FAULTS)('[SPEC:RQC-19] throws the remote-changed error and changes nothing when %s', async (_why, fault) => {
    const h = await build({ world: { faults: [fault] } });
    const before = snapshotOf(h);

    await expectRejectsWith(h.service.pullRemoteToLocal(h.client, BIG), changedDuringDownload(BIG));

    // The first block was staged and then thrown away: the target never saw a half-written body.
    expect(rangesOf(h.world)[0]).toBe(OVER_RANGES[0]);
    expect(h.probe.markUnsupported).not.toHaveBeenCalled();
    expectLeftAlone(h, before);
    expectNotCounted(h);
  });

  it.each<[string, RangeFault, new (...args: never[]) => Error]>([
    ['a block one byte short', { atBlock: 1, kind: 'short' }, RangedIntegrityError],
    ['a server error on a block (500)', { atBlock: 1, kind: 'status', status: 500 }, NetworkError],
  ])('[SPEC:RQC-19] rejects with the transfer error and changes nothing on %s', async (_why, fault, errorType) => {
    const h = await build({ world: { faults: [fault] } });
    const before = snapshotOf(h);

    await expect(h.service.pullRemoteToLocal(h.client, BIG)).rejects.toBeInstanceOf(errorType);

    expectLeftAlone(h, before);
  });

  it('[SPEC:RQC-19] is not counted as a skip or an error and shows no count notice, whatever the outcome', async () => {
    const written = await build();
    await written.service.pullRemoteToLocal(written.client, BIG);
    expectNotCounted(written);

    const unsupported = await build({ verdict: { kind: 'unsupported', reason: 'no-partial-response' } });
    await expect(unsupported.service.pullRemoteToLocal(unsupported.client, BIG)).rejects.toThrow(/Cannot download/);
    expectNotCounted(unsupported);
    expect(unsupported.notices).toEqual([]);

    const changed = await build({ world: { faults: [{ atBlock: 1, kind: 'status', status: 404 }] } });
    await expect(changed.service.pullRemoteToLocal(changed.client, BIG)).rejects.toThrow(/changed during the download/);
    expectNotCounted(changed);
    expect(changed.notices).toEqual([]);
  });

  it('[SPEC:RQC-19] keeps the "Maximum file size" guard first: it refuses before any request', async () => {
    const h = await build({ oversize: true });
    const before = snapshotOf(h);

    await expect(h.service.pullRemoteToLocal(h.client, BIG)).rejects.toThrow(/File too large to download/);

    expect(h.world.requests).toEqual([]);
    expect(h.probe.verdict).not.toHaveBeenCalled();
    expectLeftAlone(h, before);
  });

  it.each<[number, string[]]>([
    [1048, ['GET']],
    [1049, ['RANGE', 'RANGE']],
  ])('[SPEC:RQC-19] the ceiling is floor(0.001 MB x 1 MiB) = 1048 bytes: a file of %i bytes travels as %j', async (size, kinds) => {
    const body = 'b'.repeat(size);
    const h = await build({ remoteBody: body });
    const received = await hashOf(body);

    await h.service.pullRemoteToLocal(h.client, BIG);

    expect(h.world.requests.map(q => q.kind)).toEqual(kinds);
    expect(h.world.vault.get(BIG)?.body).toBe(body);
    expect(stateOf(h)).toMatchObject({ localHash: received, remoteId: received, size });
  });

  it('[SPEC:RQC-19] pulls a file over the ceiling in one request when the ceiling is 0 (no probe, no ranges)', async () => {
    const h = await build({ ceilingMB: 0 });
    const received = await hashOf(OVER);

    await h.service.pullRemoteToLocal(h.client, BIG);

    expect(h.world.requests.map(q => q.kind)).toEqual(['GET']);
    expect(h.probe.verdict).not.toHaveBeenCalled();
    expect(h.world.localAdapter.beginStaging).not.toHaveBeenCalled();
    expect(h.world.vault.get(BIG)?.body).toBe(OVER);
    expect(stateOf(h)).toMatchObject({ localHash: received, remoteId: received });
  });
});

describe('[SPEC:RQC-20] version restore of a file over the request ceiling', () => {
  it('[SPEC:RQC-20] stats the restored file after the restore and writes it in ranges, with its SHA-256 as both the local hash and the remote id', async () => {
    const h = await build();
    const received = await hashOf(RESTORED);

    await h.versionService.restoreVersion(h.client, NEXTCLOUD, BIG, VERSION);

    expect(h.restoreVersion).toHaveBeenCalledWith(VERSION, `fid-${BIG}`);
    expect(h.world.client.statFile).toHaveBeenCalledTimes(1);
    expect(h.world.client.statFile).toHaveBeenCalledWith(BIG);
    // The order is restore, then stat, then the ranges.
    const order = [
      h.restoreVersion.mock.invocationCallOrder[0],
      h.world.client.statFile.mock.invocationCallOrder[0],
      h.world.client.getRange.mock.invocationCallOrder[0],
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));

    expect(rangesOf(h.world)).toEqual(OVER_RANGES);
    expect(countOf(h.world, 'GET')).toBe(0);
    expect(h.world.client.downloadFile).not.toHaveBeenCalled();
    expect(h.world.vault.get(BIG)?.body).toBe(RESTORED);
    expect(h.world.stagingLeft()).toEqual([]);
    expect(stateOf(h)).toMatchObject({
      localHash: received, remoteId: received, idType: 'sha256', size: 3000, localSize: 3000,
      remoteFileId: `fid-${BIG}`, isConflicted: false,
    });
    expect(h.save).toHaveBeenCalledTimes(1);
    // A restore is not a sync: no history entry, no count.
    expect(h.history).not.toHaveBeenCalled();
    expectNotCounted(h);
  });

  it('[SPEC:RQC-20] records the received SHA-256 as the remote id also when the listing carries no checksum', async () => {
    const h = await build({ world: { noChecksum: true } });
    const received = await hashOf(RESTORED);

    await h.versionService.restoreVersion(h.client, NEXTCLOUD, BIG, VERSION);

    expect(rangesOf(h.world)).toEqual(OVER_RANGES);
    expect(stateOf(h)).toMatchObject({ localHash: received, remoteId: received, idType: 'sha256' });
  });

  it.each(UNSUPPORTED_BY_VERDICT)('[SPEC:RQC-20] throws the pull error (not a restore variant) and leaves the local file and state alone when %s', async (_why, verdict, reason) => {
    const h = await build({ verdict });
    const before = snapshotOf(h);

    await expectRejectsWith(h.versionService.restoreVersion(h.client, NEXTCLOUD, BIG, VERSION), cannotDownload(BIG, reason));

    // The server already restored the version; the failure is only that this device cannot fetch it in parts.
    expect(h.restoreVersion).toHaveBeenCalledTimes(1);
    expect(h.world.requests).toEqual([]);
    expectLeftAlone(h, before);
  });

  it('[SPEC:RQC-20] throws the pull error for a restored file that has only a weak ETag', async () => {
    const h = await build({ world: { weakEtag: true } });
    const before = snapshotOf(h);

    await expectRejectsWith(h.versionService.restoreVersion(h.client, NEXTCLOUD, BIG, VERSION), cannotDownload(BIG, 'weak-etag'));

    expect(h.world.requests).toEqual([]);
    expectLeftAlone(h, before);
  });

  it.each(SERVER_MODES)('[SPEC:RQC-20] throws the pull error and reports the server to the probe when it answers as %s', async (mode, reason) => {
    const h = await build({ world: { serverMode: mode } });
    const before = snapshotOf(h);

    await expectRejectsWith(h.versionService.restoreVersion(h.client, NEXTCLOUD, BIG, VERSION), cannotDownload(BIG, reason));

    expect(h.probe.markUnsupported).toHaveBeenCalledWith(h.client, reason);
    expect(countOf(h.world, 'GET')).toBe(0);
    expectLeftAlone(h, before);
  });

  it.each(REMOTE_CHANGED_FAULTS)('[SPEC:RQC-20] throws the remote-changed error and leaves the local file and state alone when %s', async (_why, fault) => {
    const h = await build({ world: { faults: [fault] } });
    const before = snapshotOf(h);

    await expectRejectsWith(h.versionService.restoreVersion(h.client, NEXTCLOUD, BIG, VERSION), changedDuringDownload(BIG));

    expect(h.probe.markUnsupported).not.toHaveBeenCalled();
    expectLeftAlone(h, before);
  });

  it('[SPEC:RQC-20] leaves a restored file at the ceiling unchanged: stat, then one whole-body download, no ranges', async () => {
    const h = await build({ restoredBody: AT });
    const received = await hashOf(AT);

    await h.versionService.restoreVersion(h.client, NEXTCLOUD, BIG, VERSION);

    expect(h.world.client.statFile).toHaveBeenCalledWith(BIG);
    expect(h.world.requests.map(q => q.kind)).toEqual(['GET']);
    expect(h.probe.verdict).not.toHaveBeenCalled();
    expect(h.world.localAdapter.beginStaging).not.toHaveBeenCalled();
    expect(h.world.vault.get(BIG)?.body).toBe(AT);
    expect(stateOf(h)).toMatchObject({ localHash: received, remoteId: received, idType: 'sha256', remoteFileId: `fid-${BIG}`, isConflicted: false });
    expect(h.save).toHaveBeenCalledTimes(1);
  });

  it('[SPEC:RQC-20] leaves a restore unchanged when the ceiling is 0: no stat, one whole-body download', async () => {
    const h = await build({ ceilingMB: 0 });
    const received = await hashOf(RESTORED);

    await h.versionService.restoreVersion(h.client, NEXTCLOUD, BIG, VERSION);

    expect(h.world.client.statFile).not.toHaveBeenCalled();
    expect(h.world.requests.map(q => q.kind)).toEqual(['GET']);
    expect(h.probe.verdict).not.toHaveBeenCalled();
    expect(h.world.vault.get(BIG)?.body).toBe(RESTORED);
    expect(stateOf(h)).toMatchObject({ localHash: received, remoteId: received, idType: 'sha256' });
  });

  it('[SPEC:RQC-20] refuses a whole-body download when the ceiling is set and the stat finds nothing, leaving the local file and state alone', async () => {
    const h = await build();
    const before = snapshotOf(h);
    h.world.client.statFile.mockResolvedValueOnce(null);

    await expectRejectsWith(
      h.versionService.restoreVersion(h.client, NEXTCLOUD, BIG, VERSION),
      `Cannot restore: the restored file is not on the server: ${BIG}`,
    );

    // The server already restored the version; this device just did not fetch it.
    expect(h.restoreVersion).toHaveBeenCalledTimes(1);
    expect(h.world.client.statFile).toHaveBeenCalledTimes(1);
    expect(h.world.client.downloadFile).not.toHaveBeenCalled();
    expect(h.world.requests).toEqual([]);
    expectLeftAlone(h, before);
  });
});
