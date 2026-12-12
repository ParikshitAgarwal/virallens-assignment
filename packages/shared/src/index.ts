// Shared between web (runs in the browser) and api.
// Only types, schemas and constants here: no secrets, no DB code, no Node-only modules.

import { z } from "zod";

// ---------- Auth ----------

/** bcrypt only uses the first 72 BYTES of a password; anything after is silently ignored. */
export const PASSWORD_MAX_BYTES = 72;
export const PASSWORD_MIN_LENGTH = 8;

/** UTF-8 byte length, computed by hand so this file needs neither browser nor Node APIs. */
function utf8Length(s: string): number {
  let bytes = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export const credentialsSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254, "Email is too long")
    .pipe(z.email("Enter a valid email address")),
  password: z
    .string()
    .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
    .refine((p) => utf8Length(p) <= PASSWORD_MAX_BYTES, {
      // Bytes, not characters: emoji and many non-Latin characters take 2–4 bytes each.
      message: "Password is too long",
    }),
});
export type Credentials = z.infer<typeof credentialsSchema>;

/** What the API returns about a user. Never includes the password hash. */
export interface PublicUser {
  id: string;
  email: string;
  createdAt: string;
}

// ---------- API errors ----------

export interface ApiError {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}
