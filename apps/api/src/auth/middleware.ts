import type { Request, RequestHandler } from "express";
import { config } from "../config";
import { HttpError } from "../errors";
import { AUTH_COOKIE, verifyToken } from "./jwt";

export interface AuthUser {
  id: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

/** Attaches req.user when the auth cookie holds a valid token. The user id only ever comes from here. */
export const loadUser: RequestHandler = async (req, _res, next) => {
  const token: unknown = req.cookies?.[AUTH_COOKIE];
  if (typeof token === "string" && token.length > 0 && token.length < 2048) {
    const userId = await verifyToken(token);
    if (userId) req.user = { id: userId };
  }
  next();
};

export const requireAuth: RequestHandler = (req, _res, next) => {
  if (!req.user) throw new HttpError(401, "unauthorized", "Please sign in");
  next();
};

/** For handlers behind requireAuth: the signed-in user's id. */
export function currentUserId(req: Request): string {
  if (!req.user) throw new HttpError(401, "unauthorized", "Please sign in");
  return req.user.id;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF defence, second layer after SameSite=Lax: a state-changing request that comes from a
 * browser page on another site carries that site's Origin, and is refused.
 * Requests without an Origin header are allowed: browsers always send it on cross-site POSTs,
 * so a missing Origin means a non-browser client (curl, tests), which can't carry out CSRF.
 */
export const originCheck: RequestHandler = (req, _res, next) => {
  if (SAFE_METHODS.has(req.method)) return next();
  const origin = req.get("origin");
  if (origin !== undefined && origin !== config.APP_ORIGIN) {
    throw new HttpError(403, "bad_origin", "Request origin not allowed");
  }
  next();
};
