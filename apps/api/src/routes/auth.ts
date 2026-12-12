import { Router } from "express";
import { rateLimit } from "express-rate-limit";
import { eq } from "drizzle-orm";
import { credentialsSchema, type PublicUser } from "@app/shared";
import { db } from "../db/client";
import { users } from "../db/schema";
import { HttpError } from "../errors";
import { hashPassword, verifyAgainstDummy, verifyPassword } from "../auth/password";
import { clearAuthCookie, setAuthCookie } from "../auth/jwt";
import { currentUserId, requireAuth } from "../auth/middleware";

export const authRouter = Router();

/**
 * Slows down password guessing. In memory: counts reset on restart and aren't shared between
 * instances, which is acceptable for a single API instance.
 */
const credentialLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: { code: "rate_limited", message: "Too many attempts. Try again in a few minutes." } },
});

const publicUser = (u: { id: string; email: string; createdAt: Date }): PublicUser => ({
  id: u.id,
  email: u.email,
  createdAt: u.createdAt.toISOString(),
});

const publicColumns = { id: users.id, email: users.email, createdAt: users.createdAt };

authRouter.post("/signup", credentialLimiter, async (req, res) => {
  const { email, password } = credentialsSchema.parse(req.body);
  const passwordHash = await hashPassword(password);

  const [user] = await db
    .insert(users)
    .values({ email, passwordHash })
    .onConflictDoNothing({ target: users.email })
    .returning(publicColumns);

  // Signup has to say the email is taken; login never reveals whether an email exists.
  if (!user) throw new HttpError(409, "email_taken", "An account with this email already exists");

  await setAuthCookie(res, user.id);
  res.status(201).json({ user: publicUser(user) });
});

authRouter.post("/login", credentialLimiter, async (req, res) => {
  const { email, password } = credentialsSchema.parse(req.body);

  const [user] = await db
    .select({ ...publicColumns, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  const ok = user ? await verifyPassword(password, user.passwordHash) : await verifyAgainstDummy(password);
  if (!user || !ok) throw new HttpError(401, "invalid_credentials", "Invalid email or password");

  await setAuthCookie(res, user.id);
  res.json({ user: publicUser(user) });
});

/** Clears the cookie in this browser. A copied token stays valid until it expires (see README). */
authRouter.post("/logout", (_req, res) => {
  clearAuthCookie(res);
  res.status(204).end();
});

authRouter.get("/me", requireAuth, async (req, res) => {
  const [user] = await db
    .select(publicColumns)
    .from(users)
    .where(eq(users.id, currentUserId(req)))
    .limit(1);

  // A valid token for a deleted account: treat as signed out.
  if (!user) {
    clearAuthCookie(res);
    throw new HttpError(401, "unauthorized", "Please sign in");
  }
  res.json({ user: publicUser(user) });
});
