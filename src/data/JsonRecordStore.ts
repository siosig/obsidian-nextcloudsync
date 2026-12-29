import { DataAdapter } from 'obsidian';
import { AsyncMutex } from '../util/AsyncMutex';

const TMP_SUFFIX = '.tmp';
const SAVE_DEBOUNCE_MS = 2000;

// A path-keyed JSON file with crash-safe (tmp then rename), serialized and debounced saves. A corrupt file loads empty.
export class JsonRecordStore<T> {
  private entries: Record<string, T> = {};
  private readonly tmpPath: string;
  private readonly saveMutex = new AsyncMutex();
  private saveTimer: number | null = null;

  protected constructor(
    private readonly adapter: DataAdapter,
    private readonly storePath: string,
    private readonly parseFailureWarning: string,
  ) {
    this.tmpPath = storePath + TMP_SUFFIX;
  }

  async load(): Promise<void> {
    try {
      let readPath = this.storePath;
      let recoveredFromTmp = false;
      if (!(await this.adapter.exists(readPath))) {
        // A crash between remove(storePath) and rename(tmpPath, storePath) leaves only tmp: recover from it.
        if (!(await this.adapter.exists(this.tmpPath))) return;
        readPath = this.tmpPath;
        recoveredFromTmp = true;
      }
      const raw = await this.adapter.read(readPath);
      const parsed = JSON.parse(raw) as Record<string, T>;
      if (parsed && typeof parsed === 'object') this.entries = parsed;
      if (recoveredFromTmp) {
        // Best-effort; the next save() recreates storePath from the in-memory entries.
        await this.adapter.rename(this.tmpPath, this.storePath).catch(() => undefined);
      }
    } catch {
      // Corrupted store: start empty; entries are recorded again by normal operation.
      console.warn(this.parseFailureWarning);
    }
  }

  get(path: string): T | undefined {
    return this.entries[path];
  }

  set(path: string, value: T): void {
    this.entries[path] = value;
  }

  delete(path: string): void {
    delete this.entries[path];
  }

  paths(): string[] {
    return Object.keys(this.entries);
  }

  // Serialized so concurrent saves never race the unlink step.
  save(): Promise<void> {
    return this.saveMutex.run(() => this.doSave());
  }

  requestSave(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, SAVE_DEBOUNCE_MS);
  }

  async flush(): Promise<void> {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
      await this.save();
      return;
    }
    await this.saveMutex.run(() => undefined);
  }

  private async doSave(): Promise<void> {
    const json = JSON.stringify(this.entries);
    await this.adapter.write(this.tmpPath, json);
    if (await this.adapter.exists(this.storePath)) {
      await this.adapter.remove(this.storePath);
    }
    await this.adapter.rename(this.tmpPath, this.storePath);
  }
}
