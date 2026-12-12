# Telegram SRS implementation

A runnable TypeScript implementation of the Telegram re-engineering SRS. The SRS lives in the Claude Doc at https://claude.ai/artifact/8mQNeN4tC3F6gpwUXDw66o and covers the PSP Lecture 6 OST/FST/SST/LST templates, SRS sections 1-7, and Design and Implementation D1-D9.

## Run

```
npm install
npm run dev        # build + start on http://localhost:3000
npm test           # 176 tests (node:test + tsx, in-memory PGlite)
npm run typecheck
```

- **No setup needed:** with no `DATABASE_URL`, the server uses embedded Postgres (PGlite) stored in `.data/pglite`.
- **Real PostgreSQL:** set `DATABASE_URL`. `db/schema.sql` is applied at startup and is idempotent.
- **Test page:** open http://localhost:3000 to sign in, chat with live updates, and try every route from the API console. Open a second browser or a private window to act as another user.
- **Login codes:** without Twilio, the code is printed in the server console and also returned to the test page (dev mode only).

## Layout

| Path | Contents |
|---|---|
| `db/schema.sql` | About 50 tables. Business rules are CHECK constraints, for example slow-mode values, account TTL, invite usage limits, quiz vs multiple-choice polls, and Stars amounts. |
| `src/domain` | `errors.ts` (DomainError with Telegram RPC error names and HTTP status), `rules.ts` (limits, free/Premium pairs, admin and banned rights bitmasks, folder flags, boost levels) |
| `src/infra` | `db.ts` (pg / PGlite wrapper that maps Postgres errors to domain errors), `clock.ts`, `bus.ts` (live updates and push), `gateways.ts` (external service adapters) |
| `src/services` | Auth, Profile, Message, Group, Media, SecretChat, Call, Folder, Story, Bot, Payment and Business services |
| `src/app.ts` | Composition root and background jobs |
| `src/api/http.ts` | Client API under `/v1` (Bearer session token), Bot API at `/bot<token>/<method>` |
| `src/server.ts` | HTTP server, WebSocket live updates at `/ws?token=`, and the job timer |
| `tests/` | Tests named after the business rule each one verifies, plus an HTTP integration test |

## External services: real or dev stand-in

| Service | Real when | Otherwise |
|---|---|---|
| SMS (login codes) | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_FROM` are set | Printed to the console |
| Translation | `DEEPL_API_KEY` is set | `[lang] text` |
| Voice transcription | `OPENAI_API_KEY` is set (Whisper) | Stand-in transcript |
| Bot webhooks | Always real (HTTPS POST using fetch) | - |
| File storage | Local files in `STORAGE_DIR` | - |
| Push notifications | - | Logged; there is no FCM/APNs adapter |
| App-store receipts (Premium / Stars) | - | Dev receipts `premium:<months>:<id>` and `stars:<amount>:<id>` |

## Background jobs (`app.runJobs()`, every `JOB_INTERVAL_MS`)

- Publish scheduled messages
- Purge auto-deleted messages
- Delete inactive accounts (account TTL)
- Draw giveaways
- Mark unanswered calls as missed after 60 s
- Retry failed webhook deliveries (an update is dropped after 5 failed attempts)

## Simplifications (differences from real Telegram)

- **Protocol:** JSON over HTTP and WebSocket instead of MTProto.
- **Secret chats and calls:** the server relays the Diffie-Hellman values and ciphertext. It never sees keys, but clients must do the cryptography themselves.
- **Two-step password:** a salted scrypt verifier, not full SRP.
- **Group calls:** media relay and RTMP ingest store state only. They do not carry audio or video.
- **Inline query answers:** held in memory.
