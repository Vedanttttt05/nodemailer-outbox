# nodemailer-outbox

[![npm](https://img.shields.io/npm/v/nodemailer-outbox)](https://www.npmjs.com/package/nodemailer-outbox)
[![CI](https://github.com/Vedanttttt05/nodemailer-outbox/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Vedanttttt05/nodemailer-outbox/actions/workflows/ci.yml)
[![Licence: MIT](https://img.shields.io/npm/l/nodemailer-outbox?label=licence)](LICENSE)

**If your app crashes mid-send, this checks whether the email went out, and never blindly resends.**

Your app sends an invoice. The mail server accepts it, and then your app crashes before it hears back. Was the invoice sent? If you retry, the customer may get it twice. If you don't, maybe never.

This library saves each email in Postgres first and sends it from a worker. When a result is unclear, it looks for the email in your mailbox's Sent folder. If it still can't tell, it asks you.

**This is an early release.** The API may change before 1.0. [CHANGELOG.md](CHANGELOG.md) lists what changed.

Not affiliated with the Nodemailer project.

## Read this first

- **It does not guarantee exactly-once delivery.** Nothing built on SMTP can. It avoids blind resends and tells you when it doesn't know.
- **It needs a mailbox that saves sent mail** and that you can read over IMAP, such as Gmail. Without that, every unclear email ends up as a question for you.
- **"Sent" means the mail server accepted the email.** It can still bounce or land in spam.
- **Some emails that were never sent will wait for your answer**, for example when the app crashed just before sending. From the outside, that looks the same as a crash just after.

### When to use something else

- Your email provider has an API with **idempotency keys**: use that. The provider can then drop the second copy itself, which no SMTP client can do.
- You send large volumes or newsletters: use a bulk email provider. This library opens one connection per email and is meant for a normal mailbox.
- A lost or doubled email doesn't matter to you: plain Nodemailer is simpler.

## Install

```sh
npm install nodemailer-outbox pg
```

Needs Node.js 22.12 or newer and PostgreSQL 15 or newer (tested on 15 and 17). Works with `import` and `require` (on Node 22.12, `require` prints a warning).

## Use

```js
import pg from 'pg';
import { createOutbox } from 'nodemailer-outbox';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
pool.on('error', console.error); // without this, a lost database connection can end your process

const auth = { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD };
const outbox = createOutbox({
  db: pool,
  transport: { host: 'smtp.gmail.com', port: 465, secure: true, auth },
  imap: { host: 'imap.gmail.com', port: 993, secure: true, auth },
});

outbox.on('unknown', async (email) => {
  // Tell a person. They look into it and answer with resolve(), see below.
  await notifyAdmin(`Did "${email.subject}" reach ${email.to}? Email ${email.id}`);
});

await outbox.migrate(); // creates or upgrades the tables, in their own schema "nodemailer_outbox"
outbox.start(); // starts the worker in this process

await outbox.send({
  key: 'invoice-1042',
  from: 'Shop <shop@example.com>',
  to: 'customer@example.com',
  subject: 'Your invoice',
  text: 'Thank you for your order.',
  attachments: [{ path: '/data/invoices/1042.pdf' }],
});
```

`send()` only saves the email. A worker delivers it.

`key` is your own name for the email. Calling `send()` again with the same key returns the existing email instead of sending another. The same key with different content throws an error.

`await outbox.get(id)` and `await outbox.getByKey(key)` return the email as it is now, or `null`.

You can run workers in several processes. Call `await outbox.stop()` before your app exits, so an email that is being sent can finish.

There is a complete small app in [examples/shop.mjs](examples/shop.mjs).

### Together with your own data

Pass your transaction as `tx`. The email is then saved only if your order is.

```js
const client = await pool.connect();
await client.query('BEGIN');
// ... insert the order ...
await outbox.send(email, { tx: client });
await client.query('COMMIT');
```

With Prisma:

```js
import { fromPrisma7, fromPrisma8 } from 'nodemailer-outbox';

// Prisma 7
await prisma.$transaction(async (tx) => {
  await tx.order.create({ data: order });
  await outbox.send(email, { tx: fromPrisma7(tx) });
});

// Prisma 8
await db.transaction(async (tx) => {
  await tx.orm.public.Order.create(order);
  await outbox.send(email, { tx: fromPrisma8(tx) });
});
```

`db` in `createOutbox` is still a `pg` pool. Any other object with `query(sql, params)` that returns `{ rows }` also works as `tx`.

## What can happen to an email

| State | Meaning | What happens next |
| --- | --- | --- |
| `queued` | Waiting for a worker | Gets sent |
| `sending` | A worker has it | |
| `sent` | The server accepted it | Nothing |
| `failed` | Certainly not accepted, by any attempt | Temporary errors are retried, for up to about 12 hours. After that, or after a permanent error, you get a `failed` event. `outbox.retry(id)` tries again |
| `unknown` | It may or may not have been accepted | The Sent folder is checked for 75 minutes. If the email isn't found, you get an `unknown` event |
| `cancelled` | You stopped it before it went out | Nothing |

### Answering an `unknown` email

```js
await outbox.resolve(id, 'sent');   // it arrived, close it
await outbox.resolve(id, 'resend'); // send it again
```

"Not found in Sent" doesn't prove that the email wasn't sent, so the library never decides this for you. Ask the recipient if you can.

`resend` checks the Sent folder one last time. If the email is there after all, it is marked `sent` and **not** sent again, so look at the `state` that `resolve()` returns. It throws an error if

- the old attempt could still be running (`ATTEMPT_MAY_BE_RUNNING`): try again a few minutes later.
- the Sent folder can't be read (`SENT_CHECK_FAILED`): fix that, or pass `{ skipSentCheck: true }` to resend anyway.

If the resend is refused, the email becomes `unknown` again and never `failed`, because the first attempt may still have been accepted. The Sent checks start again, and you get another `unknown` event if the email isn't found. `email.error` says why the resend was refused.

**The remaining risk:** if the first copy shows up in Sent only after that last check, the recipient gets both. You then get a `duplicate` event.

### Cancelling an email

```js
await outbox.cancel(id);
```

This works only while it is certain that the email did not go out:

- `queued` and `failed` emails become `cancelled`, and are never sent. If a worker takes the email at the same moment, only one of the two wins.
- In any other state it throws `WRONG_STATE`. An email that is being sent can't be stopped.
- For a resend it throws `MAY_HAVE_BEEN_SENT`, even while the resend is still `queued`, because the first attempt may have been accepted.

It is final. The key stays taken, so `send()` with the same key returns the cancelled email. To send it after all, use a new key.

### Why an email failed

`email.error` is a text for people. `email.failure` is the same for your code, for example `{ reason: 'recipient', replyCode: 550 }`. It is about the last attempt.

| `reason` | Meaning |
| --- | --- |
| `recipient` | The server refused the recipient (`RCPT TO`) |
| `sender` | The server refused the sender (`MAIL FROM`) |
| `content` | The server refused the email after reading it, or it is too large |
| `attachment` | A file is missing, unreadable or changed |
| `connection` | The server could not be reached, refused the connection before the login, or the connection was lost or timed out |
| `other` | Anything else, such as a refused login, a sending limit, or a worker that never reported back |

`replyCode` is the SMTP reply code, or `null` if the server did not reply.

**`recipient` doesn't always mean that the address is wrong.** Some servers refuse every recipient when they don't like your IP address or your sender. Read `email.error` before you delete a customer's address.

### Events

| Event | When |
| --- | --- |
| `sent` (email) | The server accepted the email, it was found in Sent, or you answered `sent`. `email.confirmedBy` says which: `smtp`, `sent-folder` or `owner` |
| `unknown` (email) | The checks are over and it's still unclear |
| `failed` (email) | Certainly not accepted, and no automatic retry is left |
| `duplicate` (email, info) | More than one copy went out |
| `paused` (info) | A problem with the whole account stopped all sending |
| `error` (error) | Something else went wrong, such as a lost database connection. The worker keeps going |

All except `error` are saved in the database and repeated until your handler finishes without an error. **So a handler can run twice for the same event**, for example after a crash.

`sent` events are only saved if your app uses them: a worker with a `sent` handler must have run in the last 7 days. The other processes don't need the handler. Emails that were sent before you added it don't get an event.

### When sending pauses

Some problems would make every email fail. Then all workers pause, the current email goes back into the queue (or to `unknown`, if it was a resend), and you get a `paused` event with one of these reasons:

| Reason | What happened |
| --- | --- |
| `login` | The login was refused |
| `limit` | The daily sending limit is reached |
| `blocked` | The account is blocked, or the server refuses your connection before the login (a `5xx` reply to the greeting, EHLO/HELO or STARTTLS), for example because your IP address is on a blocklist |

One refused address doesn't pause anything. Only that email fails.

After you fix the problem:

```js
await outbox.resume();
```

A pause survives restarts. `await outbox.paused()` tells you the reason, or `null`.

### Deciding when to send

```js
const outbox = createOutbox({
  // ...
  canSend: async () => (await getSettings()).emailsEnabled,
});
```

The worker asks `canSend` before it takes an email, also for retries and resends. Unless the answer is `true`, it takes nothing and asks again later. If the function throws, or takes longer than a minute, you also get an `error` event. Sent checks and events go on.

- It belongs to one process. Set it in every process that calls `start()`.
- `true` doesn't promise that an email goes out, because another worker may take it first.
- It doesn't stop an email that is already being sent.

## Settings

| Option | Default | |
| --- | --- | --- |
| `transport` | | `host`, `port`, `secure`, `auth`, and optional `requireTLS`, `tls`, `name`. These are settings, not a Nodemailer transport object |
| `imap` | | `host`, `port`, `secure`, `auth`, and optional `tls`, `sentFolder` |
| `retry` | 12 attempts, 30 s to 4 h | `maxAttempts`, `baseDelayMs`, `maxDelayMs`. The wait doubles each time |
| `sentChecks` | 5 s, 15 s, 45 s, 2, 5, 10, 20, 40, 75 min | When to look in Sent, in milliseconds after the email became `unknown` |
| `sendTimeoutMs` | 2 min | Limit for one attempt |
| `leaseMs` | 1.5 x `sendTimeoutMs` | After this long without a result, the email becomes `unknown` |
| `canSend` | | A function that is asked before each email. See [Deciding when to send](#deciding-when-to-send) |
| `concurrency` | 1 | Emails sent at the same time by one process |
| `pollMs` | 1 s | How often to look for work |

**Login.** Use `{ user, pass }`, or OAuth2 with `{ type: 'OAuth2', user, clientId, clientSecret, refreshToken }`. If you manage tokens yourself, use `{ type: 'OAuth2', user, accessToken }`, where `accessToken` can be a function. Gmail needs an app password or OAuth2.

**Sent folder.** It is found by the flag the server puts on it, in any language. If your server has no such flag, set `imap.sentFolder` to the folder's name. The library doesn't guess.

**Attachments** are file paths. The file must still be there, unchanged, when the email is sent. Otherwise the email fails with a clear reason. The library stores the path, size and hash, not the file.

**Replies.** Set `inReplyTo` and `references` to keep an email in a thread. Every email has a `messageId` you can use for that.

**Headers.** Recipients can see `X-Outbox-Id` (random) and `X-Outbox-Attempt` (a number). Your `key` is never in the email.

**Cleaning up.** Emails stay in the database, with their content. To delete old ones:

```sql
DELETE FROM nodemailer_outbox.emails
WHERE (state = 'sent' AND next_check_at IS NULL AND sent_at < now() - interval '90 days')
   OR (state = 'cancelled' AND created_at < now() - interval '90 days');
```

After that, their keys are free again: a `send()` with an old key sends a new email.

**Upgrading.** `migrate()` also upgrades the tables of an older version and keeps your emails. A worker does nothing until that has happened. Workers of 0.1.0 can keep running meanwhile, but they don't save `sent` events.

## Test results

The automated tests run on PostgreSQL 15, the oldest supported version, and on 17. The Prisma tests run on 17 only.

They use a real database, a fake SMTP and IMAP server, and real worker processes that get killed. They count the emails **the server accepted**, not what the database says.

### Compared with plain Nodemailer

The other side is a job table in Postgres with row locks, `sendMail()`, and up to 3 tries. 10 emails per case (`npm run compare`, 23 December 2026):

| What goes wrong | Plain Nodemailer with retries | nodemailer-outbox |
| --- | --- | --- |
| Nothing goes wrong | 10 sent once | 10 sent once |
| The server says "try again later" once | 10 sent once | 10 sent once |
| Connection drops before the email is sent | 10 sent once | 10 sent once |
| Connection drops after the email is sent, but the server did not accept it | 10 sent once | 10 not sent, owner told |
| Connection drops after the server accepted it | **10 sent twice** | 10 sent once |
| Process killed before the email is sent | 10 sent once | 10 not sent, owner told |
| Process killed after the server accepted it | **10 sent twice** | 10 sent once |
| Process killed after the reply, before saving it | **10 sent twice** | 10 sent once |

The two rows with "not sent, owner told" are the price. A simple retry would have been right there, but it can't know that. It does the same thing in the three rows where it sends the email twice.

### Killed at every step

- **One worker, killed at 139 different steps** (database, SMTP, IMAP and your own functions) while sending, checking Sent, alerting, resending, cancelling and saving the owner's answer. No email was accepted twice, and the database always ended up agreeing with the server.
- **Four workers, 150 emails, 12 random kills, 23 dropped connections.** The server accepted 139 emails, each exactly once, and all 139 were marked `sent`. The other 11 were never accepted, and all 11 were marked `unknown`.

The exact numbers change a little between runs, because the timing does. The tests fail if any email is accepted twice without the owner asking for a resend.

### Tested with real Gmail

On 23 December 2026, with version 0.1.0, [scripts/gmail-crash-test.ts](scripts/gmail-crash-test.ts) sent real emails through Gmail and killed the process at the two worst moments. All three cases passed. Each time, exactly one copy was in Sent and exactly one copy reached the inbox.

| Case | Result |
| --- | --- |
| Normal send | Sent on attempt 1, confirmed by SMTP |
| Killed after Gmail accepted the email, before that was saved | The database still said `sending`. After the restart, the email became `unknown` when its lease ended, was found in Sent about 12 seconds later, and was marked `sent`. No resend |
| Killed before connecting to Gmail | After the restart, the email became `unknown`. Three Sent checks found nothing, and the `unknown` event fired. The worker ran for 60 more seconds and did not resend. After the owner chose `resend`, the email was sent on attempt 2 |

The second case was repeated the same day with version 0.2.0 and passed again: the email was found in Sent about 10 seconds after it became `unknown`, there was one copy in Sent, and there was no resend. The other two cases were only run with 0.1.0.

**Limits:** this was one Gmail account and one email per case. The lease and the Sent checks were much shorter than the defaults, so that a case takes minutes and not hours.

### Not tested

Dropped connections have only been tested with the fake mail server, so it isn't known how a real provider behaves then. Outlook, Yahoo and other providers have not been tried.

### Does Gmail keep what we search for?

One run on 23 December 2026: 22 emails from **one** Gmail account to **one** recipient.

- All 22 kept their `Message-ID` and `X-Outbox-Id`, and a standard IMAP search found all 22.
- They appeared in Sent after 0.6 to 2.6 seconds (median 1.6).
- Two emails with the same IDs were **both delivered**. Gmail did not remove the duplicate.

This is a small test at one moment. Other Gmail accounts, Google Workspace, other providers, busy times or large emails may behave differently. That's why the library searches in several ways and keeps checking for over an hour.

## Limits

- One recipient per email. No CC or BCC.
- If someone deletes the email from Sent before the check, it isn't found.
- If your database fails over to a replica that missed the last few commits, an email can be sent again. Use synchronous replication if that matters.
- No dashboard, templates, or databases other than PostgreSQL.

[DESIGN.md](DESIGN.md) explains the decisions and lists every crash case.

## Development

```sh
docker compose up -d --wait   # a throwaway Postgres on port 54329
npm ci
npm test                      # 1 to 2 minutes, sends no real email
npm run check-package         # packs the library and uses it in an empty project
```

## Licence

[MIT](LICENSE)
