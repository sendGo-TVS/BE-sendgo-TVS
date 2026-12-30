import { Router } from 'express';
import { and, asc, eq, ne, sql } from 'drizzle-orm';
import { db, users } from '../db/index.js';
import { hashPassword, publicUser, requireAdmin, requireAuth, userFromRequest, VALID_ROLES } from '../lib/auth.js';
import { connectionsForUser, getConnection, linkUserConnection, unlinkUserConnection } from '../lib/connections.js';
import { HttpError, toId } from '../lib/errors.js';
import { setUserTags, tagsForUser } from '../lib/userTags.js';

export const router = Router();

// POST /v1/users { username, password, role? } -> user
// Serves both public self-registration (unauthenticated) and administrator user creation (authenticated).
router.post('/', async (req, res) => {
  const username = String(req.body?.username ?? '').trim();
  const password = String(req.body?.password ?? '');
  const requestedRole = req.body?.role !== undefined && req.body?.role !== null ? String(req.body.role).trim() : null;

  if (username.length < 3) throw new HttpError(400, 'Username must be at least 3 characters');
  if (password.length < 6) throw new HttpError(400, 'Password must be at least 6 characters');

  if (requestedRole !== null && !VALID_ROLES.includes(requestedRole)) {
    throw new HttpError(400, `Invalid role "${requestedRole}". Allowed roles are: ${VALID_ROLES.join(', ')}`);
  }

  // Signed in -> admin creating a user. No valid token (including an expired
  // one left in the browser) -> public self-registration.
  const caller = await userFromRequest(req);

  let assignedRole = 'user';

  if (caller) {
    // Authenticated caller: must have admin privileges to create users
    if (caller.role !== 'admin') {
      throw new HttpError(403, 'Admin privileges required to create users');
    }
    // Administrator can assign any valid role; defaults to 'user' if omitted
    assignedRole = requestedRole || 'user';
  } else {
    // Unauthenticated caller: public self-registration
    // Prevent privilege escalation: reject any attempt to self-register with an elevated role
    if (requestedRole && requestedRole !== 'user') {
      throw new HttpError(403, 'Public registration cannot assign elevated roles');
    }
    assignedRole = 'user';
  }

  const [taken] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(sql`lower(${users.username})`, username.toLowerCase()));
  if (taken) throw new HttpError(409, `Username "${username}" is already taken`);

  const [user] = await db
    .insert(users)
    .values({ username, password_hash: hashPassword(password), role: assignedRole })
    .returning(publicUser);
  res.status(201).json(user);
});

router.use(requireAuth);

// GET /v1/users -> { users } (admin only)
router.get('/', requireAdmin, async (_req, res) => {
  res.json({ users: await db.select(publicUser).from(users).orderBy(asc(users.id)) });
});

async function getUser(id) {
  const [user] = await db.select({ id: users.id, role: users.role }).from(users).where(eq(users.id, toId(id, 'user id')));
  if (!user) throw new HttpError(404, `User #${id} not found`);
  return user;
}

// PATCH /v1/users/:id { role } -> user (Admin only)
router.patch('/:id', requireAdmin, async (req, res) => {
  const user = await getUser(req.params.id);
  const role = req.body?.role !== undefined ? String(req.body.role).trim() : null;
  if (!role || !VALID_ROLES.includes(role)) {
    throw new HttpError(400, `Invalid role. Allowed roles are: ${VALID_ROLES.join(', ')}`);
  }

  // Never leave the system without an admin.
  if (user.role === 'admin' && role !== 'admin') {
    const [other] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, 'admin'), ne(users.id, user.id)))
      .limit(1);
    if (!other) throw new HttpError(409, 'Cannot remove the last admin');
  }

  const [updated] = await db
    .update(users)
    .set({ role })
    .where(eq(users.id, user.id))
    .returning(publicUser);
  res.json(updated);
});

// GET /v1/users/:id/connections -> { connections } (yourself, or any user if admin)
router.get('/:id/connections', async (req, res) => {
  const user = await getUser(req.params.id);
  if (user.id !== req.user.id && req.user.role !== 'admin') {
    throw new HttpError(403, "You can only view your own connections");
  }
  res.json({ connections: await connectionsForUser(user.id) });
});

// POST /v1/users/:id/connections { connection_id } -> { connections } (admin only)
router.post('/:id/connections', requireAdmin, async (req, res) => {
  const user = await getUser(req.params.id);
  const conn = await getConnection(req.body?.connection_id);
  await linkUserConnection(user.id, conn.id);
  res.json({ connections: await connectionsForUser(user.id) });
});

// DELETE /v1/users/:id/connections/:connectionId -> { connections } (admin only)
// Also drops the user's inbox tags on that connection.
router.delete('/:id/connections/:connectionId', requireAdmin, async (req, res) => {
  const user = await getUser(req.params.id);
  const conn = await getConnection(req.params.connectionId);
  if (!(await unlinkUserConnection(user.id, conn.id))) {
    throw new HttpError(404, `Connection #${conn.id} is not linked to this user`);
  }
  res.json({ connections: await connectionsForUser(user.id) });
});

// GET /v1/users/:id/tags -> { tags } (yourself, or any user if admin)
router.get('/:id/tags', async (req, res) => {
  const user = await getUser(req.params.id);
  if (user.id !== req.user.id && req.user.role !== 'admin') {
    throw new HttpError(403, 'You can only view your own tags');
  }
  res.json({ tags: await tagsForUser(user.id) });
});

// PUT /v1/users/:id/tags { tag_ids: number[] } -> { tags } (admin only)
// Replaces the user's tags. They limit which inbox chats a non-admin user sees.
router.put('/:id/tags', requireAdmin, async (req, res) => {
  const user = await getUser(req.params.id);
  res.json({ tags: await setUserTags(user.id, req.body?.tag_ids) });
});
