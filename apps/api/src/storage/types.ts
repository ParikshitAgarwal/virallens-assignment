import type { Readable } from "node:stream";

/**
 * Where uploaded files live. Two drivers implement it:
 * - LocalDiskStorage: files on disk, used locally and in Docker (no extra service)
 * - S3Storage: any S3-compatible store, used with Cloudflare R2 when deployed
 */
export interface FileStorage {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** Throws StorageNotFoundError if the key doesn't exist. */
  getStream(key: string): Promise<Readable>;
  /** Deleting a key that doesn't exist is not an error. */
  delete(keys: string[]): Promise<void>;
}

export class StorageNotFoundError extends Error {
  constructor(key: string) {
    super(`Stored file not found: ${key}`);
  }
}

/** Keys contain only ids we generate: no filenames, no user input. */
const KEY_PATTERN = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;

export function assertValidKey(key: string): void {
  if (!KEY_PATTERN.test(key)) throw new Error(`Invalid storage key: ${key}`);
}
