import { Router } from 'express';
import { eq, sql } from 'drizzle-orm';
import { db, users } from '../db/index.js';
import { requireAuth, signToken, verifyPassword } from '../lib/auth.js';
import { HttpError } from '../lib/errors.js';

export const router = Router();

// POST /v1/auth/login { username, password } -> { token, user }
router.post('/login', async (req, res) => {
  const { username, password } = req.body ?? {};
  if (!username || !password) throw new HttpError(400, 'username and password are required');

  const [row] = await db
    .select()
    .from(users)
    .where(eq(sql`lower(${users.username})`, String(username).trim().toLowerCase()));
  if (!row || !verifyPassword(String(password), row.password_hash)) {
    throw new HttpError(401, 'Invalid username or password');
  }

  const user = { id: row.id, username: row.username, role: row.role };
  res.json({ token: signToken(user), user });
});

// GET /v1/auth/me -> { user }
router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});
