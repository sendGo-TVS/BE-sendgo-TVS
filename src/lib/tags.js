import { and, asc, desc, eq, ilike, inArray, sql } from 'drizzle-orm';
import { contactTags, db, tags } from '../db/index.js';
import { HttpError, toId } from './errors.js';

/**
 * Validates and normalizes a tag value/name.
 */
function normalizeTag(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) {
    throw new HttpError(400, 'Tag value is required');
  }
  if (trimmed.length > 50) {
    throw new HttpError(400, 'Tag value must be 50 characters or fewer');
  }
  return trimmed;
}

// Most numbers accepted in one add request; larger lists get a 400 instead of a failed query.
export const MAX_NUMBERS_PER_REQUEST = 10000;
// Rows per INSERT, well under Postgres's 65535 bind-parameter limit (3 values per row).
const INSERT_CHUNK = 1000;

// Sri Lankan WhatsApp numbers: +947XXXXXXXX or 947XXXXXXXX (94 numbers only)
const LK_PHONE_REGEX = /^\+?947\d{8}$/;

/**
 * Validates and normalizes a Sri Lankan WhatsApp mobile number.
 * Accepts +947XXXXXXXX or 947XXXXXXXX format (strictly 947 followed by 8 digits).
 * Rejects any non-Sri Lankan numbers or invalid formats.
 */
export function normalizePhoneNumber(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new HttpError(400, 'Invalid phone number format');
  }
  const cleaned = String(raw).replace(/[\s\-\(\)]/g, '');
  if (!LK_PHONE_REGEX.test(cleaned)) {
    throw new HttpError(
      400,
      `Invalid Sri Lankan number "${raw}". Only Sri Lankan mobile numbers (+947… or 947…) are allowed.`,
    );
  }
  return cleaned.replace(/^\+/, '');
}

/**
 * Creates a new tag for an authorized account/connection.
 */
export async function createTag({ tag, name, user_id, account_id, acc_id }) {
  const rawTag = tag ?? name;
  const rawAccountId = account_id ?? acc_id;
  const cleanTag = normalizeTag(rawTag);
  const numericAccountId = toId(rawAccountId, 'account_id');
  const numericUserId = toId(user_id, 'user_id');

  try {
    const [row] = await db
      .insert(tags)
      .values({
        tag: cleanTag,
        user_id: numericUserId,
        account_id: numericAccountId,
      })
      .returning();
    return row;
  } catch (err) {
    // Unique violation error code for PostgreSQL is 23505
    if ((err.cause ?? err).code === '23505') {
      throw new HttpError(409, `Tag "${cleanTag}" already exists for this account`);
    }
    // Foreign key violation error code is 23503
    if ((err.cause ?? err).code === '23503') {
      throw new HttpError(400, 'Invalid user_id or account_id reference');
    }
    throw err;
  }
}

/**
 * Retrieves all tags for a specific account/connection, ordered alphabetically.
 */
export async function getTagsByConnection(account_id) {
  const numericAccountId = toId(account_id, 'account_id');
  return db
    .select()
    .from(tags)
    .where(eq(tags.account_id, numericAccountId))
    .orderBy(asc(tags.tag), asc(tags.id));
}

/**
 * Retrieves a single tag by its primary key ID.
 */
export async function getTagById(id) {
  const numericId = toId(id, 'tag id');
  const [tag] = await db.select().from(tags).where(eq(tags.id, numericId));
  if (!tag) {
    throw new HttpError(404, `Tag #${id} not found`);
  }
  return tag;
}

/**
 * Renames an existing tag and updates its updated_at timestamp.
 */
export async function updateTag(id, { tag, name }) {
  const numericId = toId(id, 'tag id');
  const rawTag = tag ?? name;
  const cleanTag = normalizeTag(rawTag);

  try {
    const [updated] = await db
      .update(tags)
      .set({
        tag: cleanTag,
        updated_at: new Date(),
      })
      .where(eq(tags.id, numericId))
      .returning();

    if (!updated) {
      throw new HttpError(404, `Tag #${id} not found`);
    }
    return updated;
  } catch (err) {
    if ((err.cause ?? err).code === '23505') {
      throw new HttpError(409, `Tag "${cleanTag}" already exists for this account`);
    }
    throw err;
  }
}

/**
 * Deletes a tag by its primary key ID.
 */
export async function deleteTag(id) {
  const numericId = toId(id, 'tag id');
  const [deleted] = await db
    .delete(tags)
    .where(eq(tags.id, numericId))
    .returning({ id: tags.id });

  if (!deleted) {
    throw new HttpError(404, `Tag #${id} not found`);
  }
  return deleted;
}

/**
 * Assigns phone numbers to a specific tag under a connection/account.
 * Supports multiple tags per phone number, while avoiding duplicate entries for the same tag.
 */
export async function addNumbersToTag(tagId, { account_id, phone_numbers }) {
  const numericTagId = toId(tagId, 'tag id');
  const numericAccountId = toId(account_id, 'account_id');

  const tag = await getTagById(numericTagId);
  if (tag.account_id !== numericAccountId) {
    throw new HttpError(403, 'Tag does not belong to the specified account');
  }

  const rawList = Array.isArray(phone_numbers) ? phone_numbers : [phone_numbers];
  if (!rawList.length || rawList.every((n) => n === undefined || n === null || String(n).trim() === '')) {
    throw new HttpError(400, 'phone_numbers list is required and cannot be empty');
  }
  if (rawList.length > MAX_NUMBERS_PER_REQUEST) {
    throw new HttpError(400, `Too many numbers: send at most ${MAX_NUMBERS_PER_REQUEST} per request`);
  }

  const validList = [];
  const invalidList = [];

  for (const raw of rawList) {
    if (raw === undefined || raw === null || String(raw).trim() === '') continue;
    const str = String(raw).trim();
    const cleaned = str.replace(/[\s\-\(\)]/g, '');
    if (LK_PHONE_REGEX.test(cleaned)) {
      validList.push(cleaned.replace(/^\+/, ''));
    } else {
      invalidList.push(str);
    }
  }

  // Deduplicate valid phone numbers within this batch
  const normalizedPhones = [...new Set(validList)];

  if (normalizedPhones.length === 0) {
    if (invalidList.length > 0) {
      throw new HttpError(
        400,
        `No valid Sri Lankan mobile numbers found (+947… or 947…). Invalid: ${invalidList.slice(0, 3).join(', ')}`,
      );
    }
    throw new HttpError(400, 'No valid phone numbers to add');
  }

  // Check for numbers that are already assigned to this tag (in chunks, to stay under the parameter limit)
  const existingSet = new Set();
  for (let i = 0; i < normalizedPhones.length; i += INSERT_CHUNK) {
    const rows = await db
      .select({ phone_number: contactTags.phone_number })
      .from(contactTags)
      .where(
        and(
          eq(contactTags.tag_id, numericTagId),
          eq(contactTags.account_id, numericAccountId),
          inArray(contactTags.phone_number, normalizedPhones.slice(i, i + INSERT_CHUNK)),
        ),
      );
    for (const r of rows) existingSet.add(r.phone_number);
  }

  if (existingSet.size === normalizedPhones.length) {
    throw new HttpError(
      409,
      normalizedPhones.length === 1
        ? `Phone number ${normalizedPhones[0]} is already added to tag "${tag.tag}".`
        : `All provided valid numbers are already assigned to tag "${tag.tag}".`,
    );
  }

  const newNumbers = normalizedPhones.filter((p) => !existingSet.has(p));
  const rowsToInsert = newNumbers.map((phone_number) => ({
    account_id: numericAccountId,
    phone_number,
    tag_id: numericTagId,
  }));

  // Insert in chunks; onConflictDoNothing covers a number added by a parallel request in the meantime.
  const inserted = await db.transaction(async (tx) => {
    const all = [];
    for (let i = 0; i < rowsToInsert.length; i += INSERT_CHUNK) {
      const rows = await tx
        .insert(contactTags)
        .values(rowsToInsert.slice(i, i + INSERT_CHUNK))
        .onConflictDoNothing()
        .returning({ id: contactTags.id });
      all.push(...rows);
    }
    return all;
  });

  return {
    tag_id: tag.id,
    tag: tag.tag,
    account_id: tag.account_id,
    added: inserted.length,
    total: rawList.length,
    valid_count: normalizedPhones.length,
    existing: existingSet.size,
    invalid: invalidList.length,
    invalid_samples: invalidList.slice(0, 5),
    already_existed_samples: Array.from(existingSet).slice(0, 5),
  };
}

/**
 * Retrieves phone numbers strictly assigned to a specific tag (Tag Isolation).
 * Numbers belonging exclusively to other tags will never be returned.
 */
export async function getTagNumbers(tagId, { account_id, search, page = 1, limit = 50 }) {
  const numericTagId = toId(tagId, 'tag id');
  const numericAccountId = toId(account_id, 'account_id');

  const tag = await getTagById(numericTagId);
  if (tag.account_id !== numericAccountId) {
    throw new HttpError(403, 'Tag does not belong to the specified account');
  }

  const parsedPage = Math.max(1, Number(page) || 1);
  const parsedLimit = Math.min(100, Math.max(1, Number(limit) || 50));
  const offset = (parsedPage - 1) * parsedLimit;

  const conditions = [
    eq(contactTags.tag_id, numericTagId),
    eq(contactTags.account_id, numericAccountId),
  ];

  if (search && String(search).trim()) {
    // Escape LIKE wildcards so "%" and "_" are matched literally.
    const term = String(search).trim().replace(/[\\%_]/g, (c) => `\\${c}`);
    conditions.push(ilike(contactTags.phone_number, `%${term}%`));
  }

  const whereClause = and(...conditions);

  const [countResult] = await db
    .select({ count: sql`count(*)::int` })
    .from(contactTags)
    .where(whereClause);

  const total = countResult?.count ?? 0;

  const rows = await db
    .select({
      id: contactTags.id,
      phone_number: contactTags.phone_number,
      created_at: contactTags.created_at,
    })
    .from(contactTags)
    .where(whereClause)
    .orderBy(desc(contactTags.id))
    .limit(parsedLimit)
    .offset(offset);

  return {
    tag_id: tag.id,
    tag: tag.tag,
    account_id: tag.account_id,
    numbers: rows,
    pagination: {
      total,
      page: parsedPage,
      limit: parsedLimit,
      totalPages: Math.ceil(total / parsedLimit) || 1,
    },
  };
}

/**
 * Removes a phone number from a specific tag.
 * Does not affect other tags the phone number might be assigned to.
 */
export async function removeNumberFromTag(tagId, phoneNumber, { account_id }) {
  const numericTagId = toId(tagId, 'tag id');
  const numericAccountId = toId(account_id, 'account_id');
  const cleanPhone = normalizePhoneNumber(phoneNumber);

  const tag = await getTagById(numericTagId);
  if (tag.account_id !== numericAccountId) {
    throw new HttpError(403, 'Tag does not belong to the specified account');
  }

  const [deleted] = await db
    .delete(contactTags)
    .where(
      and(
        eq(contactTags.tag_id, numericTagId),
        eq(contactTags.account_id, numericAccountId),
        eq(contactTags.phone_number, cleanPhone),
      ),
    )
    .returning({ id: contactTags.id, phone_number: contactTags.phone_number });

  if (!deleted) {
    throw new HttpError(404, `Phone number "${cleanPhone}" is not assigned to tag #${tagId}`);
  }

  return {
    success: true,
    tag_id: tag.id,
    tag: tag.tag,
    phone_number: deleted.phone_number,
  };
}

/**
 * Retrieves all tags associated with a specific phone number under an account.
 */
export async function getTagsForNumber(phoneNumber, { account_id }) {
  const numericAccountId = toId(account_id, 'account_id');
  const cleanPhone = normalizePhoneNumber(phoneNumber);

  const rows = await db
    .select({
      tag_id: tags.id,
      tag: tags.tag,
      assigned_at: contactTags.created_at,
    })
    .from(contactTags)
    .innerJoin(tags, eq(tags.id, contactTags.tag_id))
    .where(
      and(
        eq(contactTags.account_id, numericAccountId),
        eq(contactTags.phone_number, cleanPhone),
      ),
    )
    .orderBy(asc(tags.tag));

  return rows;
}

