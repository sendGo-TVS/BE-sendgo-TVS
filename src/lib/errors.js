// Errors become `{ error: { code, message, details } }`, the shape the frontend's
// ApiCallError expects.
export class HttpError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function errorHandler(err, req, res, _next) {
  if (err instanceof HttpError) {
    return res.status(err.code).json({ error: { code: err.code, message: err.message, details: err.details } });
  }
  // Postgres unique violation (Drizzle wraps driver errors in `cause`)
  if ((err.cause ?? err).code === '23505') {
    return res.status(409).json({ error: { code: 409, message: 'That already exists' } });
  }
  // Malformed JSON body from express.json()
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 400, message: 'Invalid JSON body' } });
  }
  console.error(err);
  res.status(500).json({ error: { code: 500, message: err.message || 'Internal server error' } });
}

/** Parse a positive integer id from a route param or body field, or 400. */
export function toId(value, field = 'id') {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `${field} must be a positive integer`);
  return n;
}
