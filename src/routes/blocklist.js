import { Router } from 'express';
import { requireAuth } from '../lib/auth.js';
import { accountIdFrom, addBlocked, findBlocked, listBlocked, removeBlocked } from '../lib/blocklist.js';
import { assertUserConnection } from '../lib/connections.js';
import { HttpError } from '../lib/errors.js';
import { MAX_NUMBERS_PER_REQUEST } from '../lib/tags.js';

export const router = Router();
router.use(requireAuth);

// GET /v1/blocklist?account_id=&search=&page=1&limit=50 -> { account_id, numbers, pagination }
router.get('/', async (req, res) => {
  const accountId = accountIdFrom(req.query);
  await assertUserConnection(req.user.id, accountId, req.user.role);
  res.json(await listBlocked(accountId, req.query));
});

// POST /v1/blocklist { account_id, phone_numbers: string[], reason? } -> { added, existing, invalid, ... }
router.post('/', async (req, res) => {
  const accountId = accountIdFrom(req.body);
  await assertUserConnection(req.user.id, accountId, req.user.role);
  const phoneNumbers = req.body?.phone_numbers ?? req.body?.numbers ?? req.body?.phone_number;
  res.status(201).json(await addBlocked(accountId, { phone_numbers: phoneNumbers, reason: req.body?.reason, user_id: req.user.id }));
});

// POST /v1/blocklist/check { account_id, phone_numbers: string[] } -> { blocked: string[] }
// Lets the campaign form warn before sending which numbers will be skipped.
router.post('/check', async (req, res) => {
  const accountId = accountIdFrom(req.body);
  await assertUserConnection(req.user.id, accountId, req.user.role);
  const list = req.body?.phone_numbers;
  if (!Array.isArray(list)) throw new HttpError(400, 'phone_numbers must be an array');
  if (list.length > MAX_NUMBERS_PER_REQUEST) {
    throw new HttpError(400, `Too many numbers: send at most ${MAX_NUMBERS_PER_REQUEST} per request`);
  }
  const phones = list.map((n) => String(n ?? '').trim().replace(/[\s\-\(\)]/g, '').replace(/^\+/, '')).filter(Boolean);
  res.json({ blocked: [...(await findBlocked(accountId, phones))] });
});

// DELETE /v1/blocklist/:phone?account_id= -> { success, account_id, phone_number }
router.delete('/:phone', async (req, res) => {
  const accountId = accountIdFrom(req.query);
  await assertUserConnection(req.user.id, accountId, req.user.role);
  res.json(await removeBlocked(accountId, req.params.phone));
});
