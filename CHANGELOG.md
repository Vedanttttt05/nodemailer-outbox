# Changelog

The API may change before 1.0.

## 0.2.0

**Upgrading from 0.1.0:** call `migrate()` before `start()`, as before. It upgrades your tables and keeps your emails. Until it has run, workers of this version don't send anything.

- New event `sent`. It is saved and repeated like the others, and also fires when an email is found in Sent or when you answer `sent`. It is only saved for apps that use it.
- New option `canSend`, a function that is asked before each email.
- New `outbox.cancel(id)` for `queued` and `failed` emails, and a new state `cancelled`.
- New `email.failure` with a `reason` and the SMTP `replyCode`. It is `null` for attempts made by 0.1.0.
- New `outbox.getByKey(key)`.
- `migrate()` no longer waits for open transactions when there is nothing to upgrade.

If your code handles every `state` one by one, add `cancelled`. If you delete old emails with the SQL from the README, it now covers cancelled ones too.

## 0.1.0

First release.

- Saves each email in PostgreSQL, also inside your own transaction (`pg`, Prisma 7, Prisma 8), and sends it from a worker with Nodemailer.
- Looks for an email in the Sent folder when a crash or a lost connection leaves the result unclear.
- Never resends an unclear email by itself. You get an `unknown` event and answer with `resolve()`.
- Retries temporary errors, and pauses all workers when the problem is the account or the connection.
- Tells you about `unknown`, `failed`, `duplicate` and `paused` with events that survive a crash.

See [Limits](README.md#limits) for what it doesn't do.
