import { and, desc, eq, ilike, inArray, sql } from 'drizzle-orm';
import { blockedNumbers, db } from '../db/index.js';
import { HttpError, toId } from './errors.js';
import { MAX_NUMBERS_PER_REQUEST, normalizePhoneNumber } from './tags.js';

// Rows per query, well under Postgres's 65535 bind-parameter limit.
const CHUNK = 1000;
const LK_PHONE_REGEX = /^\+?947\d{8}$/;

/**
 * Returns the subset of `phoneNumbers` that are blocked for a connection, as a Set.
 * Numbers are compared as given (callers pass the normalized 947… form).
 */
export async function findBlocked(accountId, phoneNumbers, tx = db) {
  const blocked = new Set();
  const list = [...new Set(phoneNumbers)];
  for (let i = 0; i < list.length; i += CHUNK) {
    const rows = await tx
      .select({ phone_number: blockedNumbers.phone_number })
      .from(blockedNumbers)
      .where(and(eq(blockedNumbers.account_id, accountId), inArray(blockedNumbers.phone_number, list.slice(i, i + CHUNK))));
    for (const r of rows) blocked.add(r.phone_number);
  }
  return blocked;
}

/** Paginated list of a connection's blocked numbers, newest first. */
export async function listBlocked(accountId, { search, page = 1, limit = 50 }) {
  const parsedPage = Math.max(1, Number(page) || 1);
  const parsedLimit = Math.min(100, Math.max(1, Number(limit) || 50));

  const conditions = [eq(blockedNumbers.account_id, accountId)];
  if (search && String(search).trim()) {
    // Escape LIKE wildcards so "%" and "_" are matched literally.
    const term = String(search).trim().replace(/[\\%_]/g, (c) => `\\${c}`);
    conditions.push(ilike(blockedNumbers.phone_number, `%${term}%`));
  }
  const where = and(...conditions);

  const [{ total }] = await db.select({ total: sql`count(*)::int` }).from(blockedNumbers).where(where);
  const numbers = await db
    .select({
      id: blockedNumbers.id,
      phone_number: blockedNumbers.phone_number,
      reason: blockedNumbers.reason,
      created_at: blockedNumbers.created_at,
    })
    .from(blockedNumbers)
    .where(where)
    .orderBy(desc(blockedNumbers.id))
    .limit(parsedLimit)
    .offset((parsedPage - 1) * parsedLimit);

  return {
    account_id: accountId,
    numbers,
    pagination: { total, page: parsedPage, limit: parsedLimit, totalPages: Math.ceil(total / parsedLimit) || 1 },
  };
}

/** Adds numbers to a connection's block list, skipping ones already blocked. */
export async function addBlocked(accountId, { phone_numbers, reason, user_id }) {
  const rawList = (Array.isArray(phone_numbers) ? phone_numbers : [phone_numbers]).filter(
    (n) => n !== undefined && n !== null && String(n).trim() !== '',
  );
  if (!rawList.length) throw new HttpError(400, 'phone_numbers list is required and cannot be empty');
  if (rawList.length > MAX_NUMBERS_PER_REQUEST) {
    throw new HttpError(400, `Too many numbers: send at most ${MAX_NUMBERS_PER_REQUEST} per request`);
  }

  const valid = [];
  const invalid = [];
  for (const raw of rawList) {
    const cleaned = String(raw).trim().replace(/[\s\-\(\)]/g, '');
    if (LK_PHONE_REGEX.test(cleaned)) valid.push(cleaned.replace(/^\+/, ''));
    else invalid.push(String(raw).trim());
  }
  const phones = [...new Set(valid)];
  if (!phones.length) {
    throw new HttpError(
      400,
      `No valid Sri Lankan mobile numbers found (+947… or 947…). Invalid: ${invalid.slice(0, 3).join(', ')}`,
    );
  }

  const cleanReason = String(reason ?? '').trim().slice(0, 200) || null;
  const inserted = await db.transaction(async (tx) => {
    const all = [];
    for (let i = 0; i < phones.length; i += CHUNK) {
      const rows = await tx
        .insert(blockedNumbers)
        .values(
          phones.slice(i, i + CHUNK).map((phone_number) => ({
            account_id: accountId,
            phone_number,
            reason: cleanReason,
            created_by: user_id ?? null,
          })),
        )
        .onConflictDoNothing()
        .returning({ id: blockedNumbers.id });
      all.push(...rows);
    }
    return all;
  });

  return {
    account_id: accountId,
    added: inserted.length,
    total: rawList.length,
    valid_count: phones.length,
    existing: phones.length - inserted.length,
    invalid: invalid.length,
    invalid_samples: invalid.slice(0, 5),
  };
}

/** Removes one number from a connection's block list, or 404. */
export async function removeBlocked(accountId, phoneNumber) {
  const phone = normalizePhoneNumber(phoneNumber);
  const [row] = await db
    .delete(blockedNumbers)
    .where(and(eq(blockedNumbers.account_id, accountId), eq(blockedNumbers.phone_number, phone)))
    .returning({ phone_number: blockedNumbers.phone_number });
  if (!row) throw new HttpError(404, `Phone number "${phone}" is not in the block list`);
  return { success: true, account_id: accountId, phone_number: row.phone_number };
}

/** Parses account_id from a query string or body field. */
export function accountIdFrom(source) {
  const raw = source?.account_id ?? source?.acc_id;
  if (raw === undefined || raw === null || raw === '') throw new HttpError(400, 'account_id is required');
  return toId(raw, 'account_id');
}
