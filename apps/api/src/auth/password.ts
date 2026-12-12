import bcrypt from "bcryptjs";

/** Cost 12 ≈ 250 ms per hash: fine for a login, slow for anyone guessing passwords. */
const COST = 12;

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, COST);
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

// Used when the email doesn't exist, so "unknown email" takes as long as "wrong password"
// and response times can't reveal which emails have accounts.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password-only-for-equal-timing", COST);

export async function verifyAgainstDummy(password: string): Promise<false> {
  await bcrypt.compare(password, DUMMY_HASH);
  return false;
}
