import { and, asc, eq, inArray } from 'drizzle-orm';
import { connections, db, tags, userConnections, userTags } from '../db/index.js';
import { whapi } from '../whapi.js';
import { HttpError, toId } from './errors.js';

/** Load a connection by id, or throw 404. */
export async function getConnection(id, field = 'connection_id') {
  const [conn] = await db.select().from(connections).where(eq(connections.id, toId(id, field)));
  if (!conn) throw new HttpError(404, `Connection #${id} not found`);
  return conn;
}

/** Verify that the given user has access to the connection (admin or linked in user_connections). */
export async function assertUserConnection(userId, connectionId, role = 'user') {
  const conn = await getConnection(connectionId);
  if (role === 'admin') return conn;

  const [link] = await db
    .select({ user_id: userConnections.user_id })
    .from(userConnections)
    .where(and(eq(userConnections.user_id, userId), eq(userConnections.connection_id, conn.id)))
    .limit(1);

  if (!link) {
    throw new HttpError(403, `You do not have access to connection #${connectionId}`);
  }
  return conn;
}

/** A Whapi client for a connection id. */
export async function clientFor(id, field) {
  const conn = await getConnection(id, field);
  return { conn, client: whapi(conn.access_token) };
}

export async function connectionsForUser(userId) {
  const rows = await db
    .select({ connection: connections })
    .from(connections)
    .innerJoin(userConnections, eq(userConnections.connection_id, connections.id))
    .where(eq(userConnections.user_id, userId))
    .orderBy(asc(connections.id));
  return rows.map((r) => r.connection);
}

export function linkUserConnection(userId, connectionId) {
  return db.insert(userConnections).values({ user_id: userId, connection_id: connectionId }).onConflictDoNothing();
}

/**
 * Removes a user's access to a connection, and their inbox tags on it (they
 * can't use them without the connection). Returns false if it wasn't linked.
 */
export async function unlinkUserConnection(userId, connectionId) {
  return db.transaction(async (tx) => {
    const removed = await tx
      .delete(userConnections)
      .where(and(eq(userConnections.user_id, userId), eq(userConnections.connection_id, connectionId)))
      .returning({ id: userConnections.connection_id });
    if (!removed.length) return false;
    const connTags = tx.select({ id: tags.id }).from(tags).where(eq(tags.account_id, connectionId));
    await tx.delete(userTags).where(and(eq(userTags.user_id, userId), inArray(userTags.tag_id, connTags)));
    return true;
  });
}
