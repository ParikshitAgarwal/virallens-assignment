import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { assertValidKey, StorageNotFoundError, type FileStorage } from "./types";

export class LocalDiskStorage implements FileStorage {
  private readonly root: string;

  constructor(rootDir: string) {
    this.root = path.resolve(rootDir);
  }

  /** Maps a key to a path, refusing anything that would land outside the storage folder. */
  private pathFor(key: string): string {
    assertValidKey(key);
    const full = path.resolve(this.root, key);
    if (!full.startsWith(this.root + path.sep)) throw new Error(`Storage key escapes root: ${key}`);
    return full;
  }

  async put(key: string, body: Buffer): Promise<void> {
    const target = this.pathFor(key);
    await mkdir(path.dirname(target), { recursive: true });
    // Write to a temp file, then rename: a crash never leaves a half-written file under the real key.
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, body, { flag: "wx" });
      await rename(temp, target);
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    }
  }

  async getStream(key: string): Promise<Readable> {
    const file = this.pathFor(key);
    // Open first so a missing file surfaces here as StorageNotFoundError, not mid-response.
    try {
      const handle = await open(file, "r");
      await handle.close();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new StorageNotFoundError(key);
      throw err;
    }
    return createReadStream(file);
  }

  async delete(keys: string[]): Promise<void> {
    for (const key of keys) {
      await rm(this.pathFor(key), { force: true });
    }
  }
}
