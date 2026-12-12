import type { Readable } from "node:stream";
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { assertValidKey, StorageNotFoundError, type FileStorage } from "./types";

export interface S3StorageOptions {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** true for most self-hosted S3 servers; false for Cloudflare R2 and AWS. */
  forcePathStyle: boolean;
}

/**
 * Any S3-compatible store (Cloudflare R2 in production). The bucket must already exist and be
 * private: files only ever reach the browser streamed through the API after an ownership check.
 */
export class S3Storage implements FileStorage {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(opts: S3StorageOptions) {
    this.bucket = opts.bucket;
    this.client = new S3Client({
      endpoint: opts.endpoint,
      region: opts.region,
      forcePathStyle: opts.forcePathStyle,
      credentials: { accessKeyId: opts.accessKeyId, secretAccessKey: opts.secretAccessKey },
    });
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    assertValidKey(key);
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }),
    );
  }

  async getStream(key: string): Promise<Readable> {
    assertValidKey(key);
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      if (!res.Body) throw new StorageNotFoundError(key);
      // In Node the SDK returns the body as a Readable stream.
      return res.Body as Readable;
    } catch (err) {
      if ((err as { name?: string }).name === "NoSuchKey") throw new StorageNotFoundError(key);
      throw err;
    }
  }

  async delete(keys: string[]): Promise<void> {
    keys.forEach(assertValidKey);
    // DeleteObjects accepts at most 1000 keys per request. Missing keys count as deleted.
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      const res = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
        }),
      );
      if (res.Errors && res.Errors.length > 0) {
        throw new Error(
          `Failed to delete ${res.Errors.length} file(s): ${res.Errors[0]?.Message ?? "unknown"}`,
        );
      }
    }
  }
}
