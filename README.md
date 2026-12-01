# MyWhatsapp API (Backend)

Express + Postgres ([Drizzle ORM](https://orm.drizzle.team)) API for the [MyWhatsapp frontend](../Frontend). It sends WhatsApp
messages through [Whapi.Cloud](https://whapi.cloud), which links to a normal
WhatsApp number as a linked device. It doesn't use Meta's official Cloud API.

## Setup

```bash
npm install
createdb free_whatsapp          # Postgres must be running
cp .env.example .env            # then set JWT_SECRET (openssl rand -hex 32)
npm start                       # http://localhost:1337 (pending migrations run on start)
```

Use `npm run dev` to restart automatically on file changes.

Then start the frontend (`cd ../Frontend && npm run dev`) and open http://localhost:3000:

1. **Create account** on the login screen.
2. **Connections**: paste your Whapi channel token. The channel's QR code must be scanned
   in WhatsApp → Linked devices first. The phone number is detected automatically.
3. **Templates → +**: create a message (an image or text header, the body, a footer,
   and link or call buttons). It can be used straight away.
4. **Campaigns → +**: pick the template and paste numbers to send to.

## Database (Drizzle)

- Tables are defined in [src/db/schema.js](src/db/schema.js). Field names are snake_case, so rows
  go out as JSON in exactly the shape the frontend expects.
- Migrations live in [drizzle/](drizzle/) and are applied automatically when the server starts.
- To change the schema:
  1. Edit `schema.js`.
  2. Run `npm run db:generate` to write a new SQL migration, and review it.
  3. Restart the server, or run `npm run db:migrate`.
- `npm run db:studio` opens Drizzle Studio for browsing the data.
- All queries use Drizzle's query builder or its `sql` tagged template, so values are always
  sent as parameters and never pasted into SQL strings.

## How the frontend's features map to Whapi

| Feature | How it works here |
|---|---|
| Connection | One Whapi channel. `access_token` is the Whapi token and `phone_number_id` is the channel id. |
| Templates | Stored in Postgres and always `APPROVED`. There are three kinds. A **message** is text, or an image with a caption; the header text is **bold** and the footer _italic_. A **buttons** template sends real WhatsApp buttons (Link, Call, Copy code, Reply; up to 3) through `/messages/interactive`. If Whapi rejects the buttons, the message goes out with the links as text instead. A **poll** is a question with 2–12 options, sent through `/messages/poll`. `{{1}}`-style placeholders are filled only by `send-template` parameters. |
| Status | Posts a WhatsApp Status through `/messages/story/text` or `/messages/story/media`. Contacts see it for 24 hours, and posts are saved in the `statuses` table. `contacts` limits who sees it, which is useful for testing. |
| Campaigns | Sent one number at a time, with a random 2–5 s pause between numbers (`SEND_DELAY_*_MS`). The request stays open until every number is sent. |
| Inbox | Chats are read live from Whapi (`/chats`, `/messages/list`). No webhook or public URL is needed, and there is no 24-hour reply window. |

## Endpoints

All endpoints except login, signup, health and media need `Authorization: Bearer <token>`.
Errors look like `{ "error": { "code", "message", "details" } }`.

- `GET  /v1/health`
- `POST /v1/auth/login` `{ username, password }` → `{ token, user }` · `GET /v1/auth/me`
- `POST /v1/users` (open signup) · `GET /v1/users` · `GET|POST /v1/users/:id/connections`
- `POST /v1/connections` `{ access_token, label? }` · `GET /v1/connections/:id/status`
- `GET|POST /v1/whatsapp/:connectionId/templates` · `DELETE .../templates/:name?language=`
  (POST body: `{ name, language, header?, body, footer?, buttons? }` or `{ name, language, body, poll: { options, multiple } }`)
- `POST /v1/whatsapp/:connectionId/send-template` `{ to, template, language?, components?, image? }`
- `POST /v1/campaigns` `{ name, connection_id, template, language, image?, to: [] }`
- `GET /v1/campaigns` · `GET /v1/campaigns/:id` · `DELETE /v1/campaigns/:id` · `DELETE /v1/campaigns` `{ ids }`
- `GET /v1/conversations?connection_id=` · `GET /v1/conversations/:number?connection_id=`
- `POST /v1/conversations/:number/reply` `{ connection_id, text?, image? }`
- `GET /v1/media/:id?connection_id=` (no auth, because `<img>` tags can't send a token)
- `GET /v1/status?connection_id=` · `POST /v1/status` `{ connection_id, type: text|image, caption, background_color?, media?, contacts? }`
- `GET /v1/dashboard?days=30`

## Command-line sender

The original script still works and uses `WHAPI_TOKEN` from `.env`:

```bash
npm run send -- 94771234567,94711111111 "Caption" --image ./photo.jpg
```

## Warnings

- Whapi uses an unofficial connection. Bulk messages to people who haven't saved your
  number can get it **banned**. Keep campaigns small and send only to people who expect to hear from you.
- Anyone who can reach the API can create an account, and every signed-in user can use every connection.
  That's fine for an internal tool on a private network, but don't expose it publicly as it is.
