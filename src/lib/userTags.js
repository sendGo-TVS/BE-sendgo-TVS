import { and, asc, eq, inArray } from 'drizzle-orm';
import { connections, contactTags, db, tags, userTags } from '../db/index.js';
import { HttpError, toId } from './errors.js';

/** "+94 77-123 4567" / "94771234567@s.whatsapp.net" -> "94771234567" */
export const phoneKey = (n) =>
  String(n ?? '').replace(/@.*$/, '').replace(/[\s\-()]/g, '').replace(/^\+/, '');

/**
 * Inbox numbers a user may see on a connection: null means all (admins),
 * otherwise a Set of numbers from the user's tags on that connection. A user
 * with no tags gets an empty Set, so they see no chats.
 */
export async function inboxScope(user, connectionId) {
  if (user.role === 'admin') return null;
  const rows = await db
    .selectDistinct({ phone_number: contactTags.phone_number })
    .from(userTags)
    .innerJoin(tags, eq(tags.id, userTags.tag_id))
    .innerJoin(contactTags, eq(contactTags.tag_id, tags.id))
    .where(and(eq(userTags.user_id, user.id), eq(tags.account_id, connectionId)));
  return new Set(rows.map((r) => phoneKey(r.phone_number)));
}

/** Throws 403 unless the number is inside the scope. */
export function assertInScope(scope, number) {
  if (scope && !scope.has(phoneKey(number))) {
    throw new HttpError(403, 'This chat is not in your assigned tags');
  }
}

/** Tags assigned to a user, with their connection. */
export function tagsForUser(userId) {
  return db
    .select({
      id: tags.id,
      tag: tags.tag,
      account_id: tags.account_id,
      connection_label: connections.label,
      connection_phone: connections.phone_number,
    })
    .from(userTags)
    .innerJoin(tags, eq(tags.id, userTags.tag_id))
    .innerJoin(connections, eq(connections.id, tags.account_id))
    .where(eq(userTags.user_id, userId))
    .orderBy(asc(tags.account_id), asc(tags.tag));
}

/** Replaces a user's tags with `tagIds` (an empty list removes them all). */
export async function setUserTags(userId, tagIds) {
  if (!Array.isArray(tagIds)) throw new HttpError(400, 'tag_ids must be an array');
  const ids = [...new Set(tagIds.map((id) => toId(id, 'tag_ids[]')))];

  if (ids.length) {
    const found = await db.select({ id: tags.id }).from(tags).where(inArray(tags.id, ids));
    if (found.length !== ids.length) {
      const known = new Set(found.map((t) => t.id));
      throw new HttpError(404, `Tag #${ids.find((id) => !known.has(id))} not found`);
    }
  }

  await db.transaction(async (tx) => {
    await tx.delete(userTags).where(eq(userTags.user_id, userId));
    if (ids.length) await tx.insert(userTags).values(ids.map((tag_id) => ({ user_id: userId, tag_id })));
  });
  return tagsForUser(userId);
}
