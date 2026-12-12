import type { CookieOptions, Response } from "express";
import { SignJWT, jwtVerify } from "jose";
import { config } from "../config";

export const AUTH_COOKIE = "token";
const TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const ISSUER = "docs-chat-api";
const AUDIENCE = "docs-chat-web";

const key = new TextEncoder().encode(config.JWT_SECRET);

const cookieOptions: CookieOptions = {
  httpOnly: true, // JavaScript can't read it, so an injected script can't steal it
  secure: config.COOKIE_SECURE, // HTTPS only when deployed
  sameSite: "lax", // not sent on cross-site POSTs (CSRF), still sent on normal links
  path: "/",
};

/** The token holds only the user id: anyone holding a JWT can decode it, so nothing sensitive goes in. */
async function signToken(userId: string): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${TTL_SECONDS}s`)
    .sign(key);
}

/** Returns the user id, or null for a missing, forged, expired or malformed token. */
export async function verifyToken(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, key, {
      algorithms: ["HS256"], // pin the algorithm: never accept "none" or a swapped one
      issuer: ISSUER,
      audience: AUDIENCE,
    });
    return typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
}

export async function setAuthCookie(res: Response, userId: string): Promise<void> {
  res.cookie(AUTH_COOKIE, await signToken(userId), { ...cookieOptions, maxAge: TTL_SECONDS * 1000 });
}

export function clearAuthCookie(res: Response): void {
  res.clearCookie(AUTH_COOKIE, cookieOptions);
}
