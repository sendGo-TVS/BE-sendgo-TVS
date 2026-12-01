import { Router } from 'express';
import { requireAuth } from '../lib/auth.js';
import { assertUserConnection } from '../lib/connections.js';
import { HttpError, toId } from '../lib/errors.js';
import {
  addNumbersToTag,
  createTag,
  deleteTag,
  getTagById,
  getTagNumbers,
  getTagsByConnection,
  getTagsForNumber,
  removeNumberFromTag,
  updateTag,
} from '../lib/tags.js';

export const router = Router();
router.use(requireAuth);

// GET /v1/tags?account_id=<connectionId> (or acc_id) -> { tags: Tag[] }
router.get('/', async (req, res) => {
  const accountIdRaw = req.query.account_id ?? req.query.acc_id;
  if (!accountIdRaw) {
    throw new HttpError(400, 'account_id query parameter is required');
  }
  const accountId = toId(accountIdRaw, 'account_id');
  await assertUserConnection(req.user.id, accountId, req.user.role);

  const tags = await getTagsByConnection(accountId);
  res.json({ tags });
});

// GET /v1/tags/by-number/:phone?account_id=<connectionId> -> { phone_number, tags: Tag[] }
router.get('/by-number/:phone', async (req, res) => {
  const accountIdRaw = req.query.account_id ?? req.query.acc_id;
  if (!accountIdRaw) {
    throw new HttpError(400, 'account_id query parameter is required');
  }
  const accountId = toId(accountIdRaw, 'account_id');
  await assertUserConnection(req.user.id, accountId, req.user.role);

  const tags = await getTagsForNumber(req.params.phone, { account_id: accountId });
  res.json({ phone_number: req.params.phone, tags });
});

// POST /v1/tags { tag, account_id } (or { name, acc_id }) -> { tag: Tag }
router.post('/', async (req, res) => {
  const { tag, name, account_id, acc_id } = req.body ?? {};
  const tagValue = tag ?? name;
  const accountIdRaw = account_id ?? acc_id;

  if (!tagValue) throw new HttpError(400, 'tag is required');
  if (!accountIdRaw) throw new HttpError(400, 'account_id is required');

  const numericAccountId = toId(accountIdRaw, 'account_id');
  await assertUserConnection(req.user.id, numericAccountId, req.user.role);

  const created = await createTag({
    tag: tagValue,
    user_id: req.user.id,
    account_id: numericAccountId,
  });

  res.status(201).json({ tag: created });
});

// GET /v1/tags/:id/numbers?search=&page=1&limit=50 -> { tag_id, tag, numbers: [], pagination: {} }
router.get('/:id/numbers', async (req, res) => {
  const existing = await getTagById(req.params.id);
  await assertUserConnection(req.user.id, existing.account_id, req.user.role);

  const result = await getTagNumbers(existing.id, {
    account_id: existing.account_id,
    search: req.query.search,
    page: req.query.page,
    limit: req.query.limit,
  });

  res.json(result);
});

// POST /v1/tags/:id/numbers { phone_numbers: string[] } -> { tag_id, tag, added, total, existing }
router.post('/:id/numbers', async (req, res) => {
  const existing = await getTagById(req.params.id);
  await assertUserConnection(req.user.id, existing.account_id, req.user.role);

  const phoneNumbers =
    req.body?.phone_numbers ??
    req.body?.numbers ??
    (req.body?.phone_number ? [req.body.phone_number] : []);

  const result = await addNumbersToTag(existing.id, {
    account_id: existing.account_id,
    phone_numbers: phoneNumbers,
  });

  res.status(201).json(result);
});

// DELETE /v1/tags/:id/numbers/:phone -> { success: true, tag_id, phone_number }
router.delete('/:id/numbers/:phone', async (req, res) => {
  const existing = await getTagById(req.params.id);
  await assertUserConnection(req.user.id, existing.account_id, req.user.role);

  const result = await removeNumberFromTag(existing.id, req.params.phone, {
    account_id: existing.account_id,
  });

  res.json(result);
});

// PATCH /v1/tags/:id { tag } (or { name }) -> { tag: Tag }
router.patch('/:id', async (req, res) => {
  const { tag, name } = req.body ?? {};
  const tagValue = tag ?? name;
  if (!tagValue) throw new HttpError(400, 'tag is required');

  const existing = await getTagById(req.params.id);
  await assertUserConnection(req.user.id, existing.account_id, req.user.role);

  const updated = await updateTag(existing.id, { tag: tagValue });
  res.json({ tag: updated });
});

// DELETE /v1/tags/:id -> { deleted: number }
router.delete('/:id', async (req, res) => {
  const existing = await getTagById(req.params.id);
  await assertUserConnection(req.user.id, existing.account_id, req.user.role);

  const deleted = await deleteTag(existing.id);
  res.json({ deleted: deleted.id });
});
