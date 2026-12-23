# Changelog

The API may change before 1.0.

## 0.1.0

First release.

- Saves each email in PostgreSQL, also inside your own transaction (`pg`, Prisma 7, Prisma 8), and sends it from a worker with Nodemailer.
- Looks for an email in the Sent folder when a crash or a lost connection leaves the result unclear.
- Never resends an unclear email by itself. You get an `unknown` event and answer with `resolve()`.
- Retries temporary errors, and pauses all workers when the problem is the account or the connection.
- Tells you about `unknown`, `failed`, `duplicate` and `paused` with events that survive a crash.

See [Limits](README.md#limits) for what it doesn't do.
