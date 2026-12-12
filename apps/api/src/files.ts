import path from "node:path";
import { ACCEPTED_UPLOAD } from "@app/shared";

/**
 * True only for a real PDF: right extension AND the PDF signature in its bytes.
 * The browser's Content-Type is not trusted. The spec allows the "%PDF-" header anywhere in the
 * first 1024 bytes (some generators put junk before it), so search there, not only at byte 0.
 */
export function isPdf(filename: string, bytes: Buffer): boolean {
  if (path.extname(filename).toLowerCase() !== ACCEPTED_UPLOAD.extension) return false;
  return bytes.subarray(0, 1024).includes("%PDF-", 0, "latin1");
}

/** Keeps the display name readable but safe to store and send back in headers. */
export function sanitizeFilename(name: string): string {
  const base = path
    .basename(name)
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  return (base || "document.pdf").slice(0, 255);
}

export function titleFromFilename(filename: string): string {
  return path.basename(filename, path.extname(filename)).trim() || filename;
}
