import { config } from "../config";
import { LocalDiskStorage } from "./local-disk";
import { S3Storage } from "./s3";
import type { FileStorage } from "./types";

export { StorageNotFoundError, type FileStorage } from "./types";

function createStorage(): FileStorage {
  if (config.STORAGE_DRIVER === "s3") {
    // config.ts guarantees these are set when the driver is s3.
    return new S3Storage({
      endpoint: config.S3_ENDPOINT!,
      region: config.S3_REGION,
      accessKeyId: config.S3_ACCESS_KEY_ID!,
      secretAccessKey: config.S3_SECRET_ACCESS_KEY!,
      bucket: config.S3_BUCKET!,
      forcePathStyle: config.S3_FORCE_PATH_STYLE,
    });
  }
  return new LocalDiskStorage(config.LOCAL_STORAGE_DIR);
}

export const storage = createStorage();

/** Ownership is visible in the key; no filename, so no odd characters or personal details. */
export function versionStorageKey(userId: string, documentId: string, versionId: string): string {
  return `users/${userId}/documents/${documentId}/${versionId}`;
}
