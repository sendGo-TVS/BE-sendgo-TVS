import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, users } from '../db/index.js';
import { HttpError } from './errors.js';

const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Supported user roles whitelist. */
export const VALID_ROLES = ['admin', 'user'];

/** User columns safe to return from the API (never the password hash). */
export const publicUser = {
  id: users.id,
  username: users.username,
  role: users.role,
  created_at: users.created_at,
};

const SECRET = process.env.JWT_SECRET || (() => {
  console.warn('⚠ JWT_SECRET is not set; using a random one, so logins reset on every restart.');
  return randomBytes(32).toString('hex');
})();

// ---- Passwords (scrypt, stored as "salt:hash") ----

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const expected = Buffer.from(hash, 'hex');
  const actual = scryptSync(password, salt, expected.length);
  return timingSafeEqual(expected, actual);
}

// ---- JWT (HS256) ----

const b64url = (input) => Buffer.from(input).toString('base64url');
const sign = (data) => createHmac('sha256', SECRET).update(data).digest('base64url');

export function signToken(user) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      sub: user.id,
      username: user.username,
      role: user.role,
      iat: now,
      exp: now + TOKEN_TTL_SECONDS,
    }),
  );
  return `${header}.${payload}.${sign(`${header}.${payload}`)}`;
}

function verifyToken(token) {
  const [header, payload, signature] = token.split('.');
  if (!header || !payload || !signature) return null;

  const expected = Buffer.from(sign(`${header}.${payload}`));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return claims.exp > Date.now() / 1000 ? claims : null;
  } catch {
    return null;
  }
}

/** The signed-in user for this request, or null if there's no valid token. */
export async function userFromRequest(req) {
  const token = req.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
  const claims = token && verifyToken(token);
  if (!claims) return null;
  const [user] = await db.select(publicUser).from(users).where(eq(users.id, Number(claims.sub)));
  return user ?? null;
}

/** Express middleware: requires `Authorization: Bearer <jwt>` and sets req.user. */
export async function requireAuth(req, _res, next) {
  const user = await userFromRequest(req);
  if (!user) throw new HttpError(401, 'Not signed in');
  req.user = user;
  next();
}

/** Express middleware: use after requireAuth. Requires the user's current role to be 'admin'. */
export function requireAdmin(req, _res, next) {
  if (req.user?.role !== 'admin') throw new HttpError(403, 'Admin privileges required');
  next();
}
