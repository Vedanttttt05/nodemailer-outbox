/**
 * All SQL of the outbox. Every method that changes an email does it in one transaction, together
 * with its attempt and the alert the owner gets about it.
 */
import type { SavedAttachment } from './attachments.ts';
import type { DeliveryResult } from './classify.ts';
import { OutboxError } from './errors.ts';
import { SCHEMA_VERSION } from './schema.ts';
import type {
  Database,
  DatabaseClient,
  DuplicateInfo,
  EmailFailure,
  EmailState,
  FailureReason,
  OutboxEmail,
  PauseInfo,
  Queryable,
} from './types.ts';

/** A row of the emails table as JSON, which looks the same through pg and through Prisma. */
export interface EmailRow {
  id: string;
  key: string;
  message_id: string;
  from_address: string;
  to_address: string;
  subject: string;
  html: string | null;
  text: string | null;
  in_reply_to: string | null;
  reference_ids: string[];
  attachments: SavedAttachment[];
  state: EmailState;
  attempt: number;
  failures: number;
  due_at: string | null;
  lease_until: string | null;
  last_error: string | null;
  failure_reason: FailureReason | null;
  reply_code: number | null;
  sent_at: string | null;
  confirmed_by: OutboxEmail['confirmedBy'];
  unknown_since: string | null;
  checks_started_at: string | null;
  checks_done: number;
  check_errors: number;
  last_check_at: string | null;
  last_check_result: 'found' | 'not-found' | 'error' | null;
  last_check_error: string | null;
  created_at: string;
}

export type NewEmail = Pick<
  EmailRow,
  | 'id'
  | 'key'
  | 'message_id'
  | 'from_address'
  | 'to_address'
  | 'subject'
  | 'html'
  | 'text'
  | 'in_reply_to'
  | 'reference_ids'
  | 'attachments'
>;

/** `attempt` is null if the copy has no readable X-Outbox-Attempt header. */
export type SentCopy = { attempt: number | null };
export type SentCheckResult = { copies: SentCopy[] } | { error: string };

export type Alert = { id: string } & (
  | { kind: 'sent' | 'unknown' | 'failed'; email: OutboxEmail }
  | { kind: 'duplicate'; email: OutboxEmail; info: DuplicateInfo }
  | { kind: 'paused'; info: PauseInfo }
);
export type AlertKind = Alert['kind'];

export interface StoreSettings {
  leaseMs: number;
  sendTimeoutMs: number;
  maxAttempts: number;
  retryDelayMs: (failures: number) => number;
  /** Offsets from the moment the checks start. */
  sentChecks: number[];
  /** Whether this process has a handler for the "sent" event. */
  handlesSent: () => boolean;
}

/** A Sent check that takes longer than this is assumed dead and given to another worker. */
const CHECK_LEASE_MS = 120_000;
/** Longer than an alert handler may take, so a handler is not started twice while it still runs. */
const ALERT_LEASE_MS = 90_000;
const MAX_ERROR_PAUSE_MS = 600_000;
/** How long "sent" events are still saved after the last worker with a handler for them stopped. */
const SENT_HANDLER_MEMORY = "interval '7 days'";

const EMAIL = 'to_jsonb(emails) AS email';
/** An email that a worker may claim right now. */
const DUE = `state = 'queued' AND due_at <= now()
             AND NOT EXISTS (SELECT 1 FROM nodemailer_outbox.control WHERE paused_at IS NOT NULL)`;
/** Adds a number of milliseconds, given as a query parameter, to the database's clock. */
const inMs = (param: string) => `now() + ${param}::float8 * interval '1 millisecond'`;

export class Store {
  readonly #db: Database;
  readonly #settings: StoreSettings;

  constructor(db: Database, settings: StoreSettings) {
    this.#db = db;
    this.#settings = settings;
  }

  /** On older tables a worker could send an email and then be unable to save the result. */
  async requireCurrentTables(): Promise<void> {
    const { rows } = await this.#db.query('SELECT schema_version FROM nodemailer_outbox.control');
    if (!(rows[0]?.schema_version >= SCHEMA_VERSION)) {
      throw new Error('The outbox tables are from an older version. Nothing is sent until migrate() has upgraded them');
    }
  }

  // ---- Queueing ----------------------------------------------------------------------------

  /** Returns null if the key is already taken. Runs inside the caller's transaction if given one. */
  async insert(email: NewEmail, tx: Queryable = this.#db): Promise<EmailRow | null> {
    const { rows } = await tx.query(
      `INSERT INTO nodemailer_outbox.emails
         (id, key, message_id, from_address, to_address, subject, html, text, in_reply_to, reference_ids, attachments)
       VALUES ($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text, $9::text, $10::jsonb, $11::jsonb)
       ON CONFLICT (key) DO NOTHING
       RETURNING ${EMAIL}`,
      [
        email.id,
        email.key,
        email.message_id,
        email.from_address,
        email.to_address,
        email.subject,
        email.html,
        email.text,
        email.in_reply_to,
        JSON.stringify(email.reference_ids),
        JSON.stringify(email.attachments),
      ],
    );
    return firstEmail(rows);
  }

  async findByKey(key: string, tx: Queryable = this.#db): Promise<EmailRow | null> {
    const { rows } = await tx.query(`SELECT ${EMAIL} FROM nodemailer_outbox.emails WHERE key = $1::text`, [key]);
    return firstEmail(rows);
  }

  async get(id: string): Promise<EmailRow | null> {
    const { rows } = await this.#db.query(`SELECT ${EMAIL} FROM nodemailer_outbox.emails WHERE id = $1::uuid`, [id]);
    return firstEmail(rows);
  }

  // ---- Sending -----------------------------------------------------------------------------

  async hasDueEmail(): Promise<boolean> {
    const { rows } = await this.#db.query(`SELECT 1 FROM nodemailer_outbox.emails WHERE ${DUE} LIMIT 1`);
    return rows.length > 0;
  }

  /**
   * Takes the next due email and marks it `sending`. When this returns, that is committed, so a
   * crash at any later point can't make another worker think the email was never tried.
   */
  async claim(): Promise<EmailRow | null> {
    return this.#transaction(async (client) => {
      // With synchronous_commit off, a database crash could forget this claim after the email went out.
      await client.query(
        `SELECT set_config('synchronous_commit', 'on', true) WHERE current_setting('synchronous_commit') = 'off'`,
      );
      const { rows } = await client.query(
        `UPDATE nodemailer_outbox.emails
         SET state = 'sending', attempt = attempt + 1, lease_until = ${inMs('$1')}, due_at = NULL
         WHERE id = (
           SELECT id FROM nodemailer_outbox.emails
           WHERE ${DUE}
           ORDER BY due_at
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING ${EMAIL}`,
        [this.#settings.leaseMs],
      );
      const email = firstEmail(rows);
      if (email) {
        await client.query(`INSERT INTO nodemailer_outbox.attempts (email_id, attempt) VALUES ($1, $2)`, [
          email.id,
          email.attempt,
        ]);
      }
      return email;
    });
  }

  /** Saves what an attempt found out, unless someone else has decided about the email since. */
  async finishAttempt(id: string, attempt: number, result: DeliveryResult): Promise<void> {
    await this.#transaction(async (client) => {
      const email = await lock(client, id);
      if (!email) return;
      const outcome = result.kind === 'accepted' ? 'accepted' : result.kind === 'unclear' ? 'unclear' : 'not-accepted';
      await client.query(
        `UPDATE nodemailer_outbox.attempts SET finished_at = now(), outcome = $3, detail = $4
         WHERE email_id = $1 AND attempt = $2`,
        [id, attempt, outcome, result.detail],
      );
      const isCurrent = email.attempt === attempt;

      if (result.kind === 'accepted') {
        // A late "accepted" is still the truth, even if the lease ran out in the meantime.
        if (isCurrent && (email.state === 'sending' || email.state === 'unknown')) {
          await this.#markSent(client, id, 'smtp');
        }
        await reportDuplicates(client, id);
        return;
      }
      if (!isCurrent) return;
      const { reason, replyCode } = result.failure;
      if (email.state !== 'sending') {
        // The lease ran out first. Only the owner may requeue an unknown email, so just leave a note.
        await client.query(
          `UPDATE nodemailer_outbox.emails SET last_error = $2, failure_reason = $3, reply_code = $4
           WHERE id = $1 AND state = 'unknown'`,
          [id, `Reported after the lease ran out (${outcome}): ${result.detail}`, reason, replyCode],
        );
        return;
      }

      if (result.kind === 'account') await pause(client, result.reason, result.detail);
      if (result.kind === 'unclear') return this.#markUnknown(client, id, result.detail, result.failure);
      if (await mayHaveGoneOutBefore(client, id, attempt)) {
        // Refusing this attempt says nothing about an earlier one. So look in Sent again, then ask the owner.
        return this.#markUnknown(client, id, `${result.detail} (An earlier attempt may have been accepted)`, result.failure);
      }

      switch (result.kind) {
        case 'account':
          await client.query(
            `UPDATE nodemailer_outbox.emails
             SET state = 'queued', due_at = now(), lease_until = NULL,
                 last_error = $2, failure_reason = $3, reply_code = $4
             WHERE id = $1`,
            [id, result.detail, reason, replyCode],
          );
          return;
        case 'temporary':
        case 'permanent': {
          const failures = email.failures + 1;
          const retry = result.kind === 'temporary' && failures < this.#settings.maxAttempts;
          await client.query(
            `UPDATE nodemailer_outbox.emails
             SET state = 'failed', failures = $2, lease_until = NULL, due_at = ${inMs('$3')},
                 last_error = $4, failure_reason = $5, reply_code = $6
             WHERE id = $1`,
            [id, failures, retry ? this.#settings.retryDelayMs(failures) : null, result.detail, reason, replyCode],
          );
          if (!retry) await addAlert(client, 'failed', id);
        }
      }
    });
  }

  /** An expired lease becomes `unknown`, never `queued`: the old worker may still be sending. */
  async expireLeases(): Promise<number> {
    return this.#transaction(async (client) => {
      const { rows } = await client.query(
        `SELECT id, attempt FROM nodemailer_outbox.emails
         WHERE state = 'sending' AND lease_until <= now()
         ORDER BY lease_until LIMIT 100 FOR UPDATE SKIP LOCKED`,
      );
      for (const { id, attempt } of rows) {
        await client.query(
          `UPDATE nodemailer_outbox.attempts SET outcome = 'unclear', detail = 'The worker never reported back'
           WHERE email_id = $1 AND attempt = $2 AND finished_at IS NULL`,
          [id, attempt],
        );
        await this.#markUnknown(client, id, 'The worker stopped before it saved a result', { reason: 'other', replyCode: null });
      }
      return rows.length;
    });
  }

  /** Failed emails whose waiting time is over go back into the queue. */
  async requeueFailed(): Promise<number> {
    const { rows } = await this.#db.query(
      `UPDATE nodemailer_outbox.emails SET state = 'queued'
       WHERE id IN (
         SELECT id FROM nodemailer_outbox.emails
         WHERE state = 'failed' AND due_at <= now() LIMIT 100 FOR UPDATE SKIP LOCKED
       ) RETURNING id`,
    );
    return rows.length;
  }

  // ---- Looking in Sent ---------------------------------------------------------------------

  /** Takes emails whose Sent check is due. If this worker dies, another one takes them later. */
  async claimSentChecks(): Promise<EmailRow[]> {
    const { rows } = await this.#db.query(
      `UPDATE nodemailer_outbox.emails SET next_check_at = ${inMs('$1')}
       WHERE id IN (
         SELECT id FROM nodemailer_outbox.emails
         WHERE next_check_at <= now() ORDER BY next_check_at LIMIT 20 FOR UPDATE SKIP LOCKED
       ) RETURNING ${EMAIL}`,
      [CHECK_LEASE_MS],
    );
    return rows.map((row) => row.email as EmailRow);
  }

  /** Returns the email as it is afterwards. */
  async recordSentCheck(checked: EmailRow, result: SentCheckResult): Promise<EmailRow | null> {
    return this.#transaction(async (client) => {
      const email = await lock(client, checked.id);
      // Someone resent or resolved it during the check. The result is about an older situation.
      if (!email || email.attempt !== checked.attempt || email.state !== checked.state) return email;

      const outcome = 'error' in result ? 'error' : result.copies.length > 0 ? 'found' : 'not-found';
      await client.query(
        `UPDATE nodemailer_outbox.emails
         SET last_check_at = now(), last_check_result = $2, last_check_error = $3 WHERE id = $1`,
        [email.id, outcome, 'error' in result ? result.error : null],
      );
      if ('copies' in result && result.copies.length > 0) {
        await saveCopies(client, email, result.copies);
        if (email.state === 'unknown') await this.#markSent(client, email.id, 'sent-folder');
        const duplicate = await reportDuplicates(client, email.id);
        if (duplicate) {
          await client.query(`UPDATE nodemailer_outbox.emails SET next_check_at = NULL WHERE id = $1`, [email.id]);
        } else if (email.state === 'sent') {
          await this.#planNextCheck(client, email, false);
        }
      } else {
        await this.#planNextCheck(client, email, outcome === 'error');
      }
      return lock(client, email.id);
    });
  }

  async #planNextCheck(client: Queryable, email: EmailRow, failed: boolean): Promise<void> {
    const { sentChecks } = this.#settings;
    const { rows } = await client.query(
      `SELECT extract(epoch FROM now() - checks_started_at)::float8 * 1000 AS elapsed
       FROM nodemailer_outbox.emails WHERE id = $1`,
      [email.id],
    );
    const elapsed = Number(rows[0].elapsed);
    const scheduleOver = elapsed >= sentChecks.at(-1)!;

    let nextInMs: number | null;
    let { checks_done: done, check_errors: errors } = email;
    if (failed) {
      // Not a check: nobody has looked. Try again soon, and don't use up the schedule.
      errors++;
      nextInMs = Math.min(sentChecks[0]! * 2 ** Math.min(errors - 1, 20), MAX_ERROR_PAUSE_MS);
    } else {
      errors = 0;
      // Offsets that passed during an outage don't need one check each.
      done = Math.max(done + 1, sentChecks.filter((offset) => offset <= elapsed).length);
      nextInMs = done < sentChecks.length ? sentChecks[done]! - elapsed : null;
    }
    await client.query(
      `UPDATE nodemailer_outbox.emails
       SET checks_done = $2, check_errors = $3, next_check_at = ${inMs('$4')} WHERE id = $1`,
      [email.id, done, errors, nextInMs],
    );
    // Tell the owner once the schedule is over, even if IMAP never worked. The event says which it was.
    if (email.state === 'unknown' && (nextInMs === null || scheduleOver)) {
      await addAlert(client, 'unknown', email.id, { attempt: email.attempt });
    }
  }

  // ---- Decisions by the owner ----------------------------------------------------------------

  async resolveSent(id: string): Promise<EmailRow> {
    return this.#transaction(async (client) => {
      requireState(await lock(client, id), id, ['unknown'], 'resolve');
      await this.#markSent(client, id, 'owner');
      return (await lock(client, id))!;
    });
  }

  /** Throws unless the email is unknown and its last attempt is certainly over. */
  async requireResendable(id: string, db: Queryable = this.#db): Promise<EmailRow> {
    const { rows } = await db.query(
      `SELECT ${EMAIL}, attempts.finished_at IS NULL
           AND now() < emails.lease_until + $2::float8 * interval '1 millisecond' AS may_be_running
       FROM nodemailer_outbox.emails
       LEFT JOIN nodemailer_outbox.attempts ON attempts.email_id = emails.id AND attempts.attempt = emails.attempt
       WHERE emails.id = $1::uuid`,
      [id, this.#settings.sendTimeoutMs],
    );
    const email = requireState(firstEmail(rows), id, ['unknown'], 'resend');
    if (rows[0].may_be_running) {
      const until = new Date(new Date(email.lease_until!).getTime() + this.#settings.sendTimeoutMs);
      throw new OutboxError(
        'ATTEMPT_MAY_BE_RUNNING',
        `Attempt ${email.attempt} never reported back and could still be sending. Resend is possible after ${until.toISOString()}`,
      );
    }
    return email;
  }

  async resend(id: string, attempt: number): Promise<EmailRow> {
    return this.#transaction(async (client) => {
      await lock(client, id);
      const email = await this.requireResendable(id, client);
      if (email.attempt !== attempt) {
        throw new OutboxError('WRONG_STATE', `Email ${id} was already resent by someone else`);
      }
      return requeue(client, id);
    });
  }

  async retry(id: string): Promise<EmailRow> {
    return this.#transaction(async (client) => {
      requireState(await lock(client, id), id, ['failed'], 'retry');
      return requeue(client, id);
    });
  }

  /**
   * Only for an email that certainly did not go out. A worker that claims it at the same moment has
   * either committed first, and then it is `sending` here, or skips the locked row.
   */
  async cancel(id: string): Promise<EmailRow> {
    return this.#transaction(async (client) => {
      const email = requireState(await lock(client, id), id, ['queued', 'failed'], 'cancel');
      if (await mayHaveGoneOutBefore(client, id, email.attempt + 1)) {
        throw new OutboxError('MAY_HAVE_BEEN_SENT', `Can't cancel email ${id}: it is a resend, and an earlier attempt may have been accepted`);
      }
      const { rows } = await client.query(
        `UPDATE nodemailer_outbox.emails SET state = 'cancelled', due_at = NULL WHERE id = $1 RETURNING ${EMAIL}`,
        [id],
      );
      await closeAlerts(client, id);
      return firstEmail(rows)!;
    });
  }

  // ---- Pause -------------------------------------------------------------------------------

  async pauseInfo(): Promise<PauseInfo | null> {
    const { rows } = await this.#db.query(
      `SELECT to_jsonb(control) AS control FROM nodemailer_outbox.control WHERE paused_at IS NOT NULL`,
    );
    const control = rows[0]?.control;
    return control
      ? { reason: control.pause_reason, detail: control.pause_detail, since: new Date(control.paused_at) }
      : null;
  }

  async resume(): Promise<void> {
    await this.#transaction(async (client) => {
      await client.query(
        `UPDATE nodemailer_outbox.control SET paused_at = NULL, pause_reason = NULL, pause_detail = NULL`,
      );
      await client.query(
        `UPDATE nodemailer_outbox.alerts SET handled_at = now() WHERE kind = 'paused' AND handled_at IS NULL`,
      );
    });
  }

  // ---- Alerts ------------------------------------------------------------------------------

  /**
   * Notes that a worker here handles "sent" events. The process that finds out that an email was
   * sent may be another one, without a handler, and has to know whether to save the event.
   */
  async noteSentHandler(): Promise<void> {
    await this.#db.query(
      `UPDATE nodemailer_outbox.control SET sent_handler_seen_at = now()
       WHERE sent_handler_seen_at IS NULL OR sent_handler_seen_at < now() - interval '1 hour'`,
    );
  }

  /** Takes one alert to deliver. It comes back by itself unless `alertHandled` is called. */
  async claimAlert(kinds: AlertKind[]): Promise<Alert | null> {
    const { rows } = await this.#db.query(
      `UPDATE nodemailer_outbox.alerts SET due_at = ${inMs('$2')}, tries = tries + 1
       WHERE id = (
         SELECT id FROM nodemailer_outbox.alerts
         WHERE handled_at IS NULL AND due_at <= now() AND kind = ANY($1::text[])
         ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED
       )
       RETURNING id, kind, details, (SELECT to_jsonb(e) FROM nodemailer_outbox.emails e WHERE e.id = email_id) AS email`,
      [kinds, ALERT_LEASE_MS],
    );
    const row = rows[0];
    if (!row) return null;
    if (row.kind === 'paused') {
      const { reason, detail, since } = row.details;
      return { id: row.id, kind: 'paused', info: { reason, detail, since: new Date(since) } };
    }
    const email = toEmail(row.email);
    return row.kind === 'duplicate'
      ? { id: row.id, kind: 'duplicate', email, info: row.details }
      : { id: row.id, kind: row.kind, email };
  }

  async alertHandled(id: string): Promise<void> {
    await this.#db.query(`UPDATE nodemailer_outbox.alerts SET handled_at = now() WHERE id = $1`, [id]);
  }

  /** The handler failed. Try again after 5s, 10s, 20s and so on, up to 10 minutes. */
  async alertFailed(id: string): Promise<void> {
    await this.#db.query(
      `UPDATE nodemailer_outbox.alerts
       SET due_at = now() + least(5 * 2 ^ least(tries - 1, 20), 600) * interval '1 second' WHERE id = $1`,
      [id],
    );
  }

  // ---- Shared steps ------------------------------------------------------------------------

  async #markUnknown(client: Queryable, id: string, error: string, failure: EmailFailure): Promise<void> {
    // lease_until stays: it tells how long a worker that never reported back could still be running.
    await client.query(
      `UPDATE nodemailer_outbox.emails
       SET state = 'unknown', unknown_since = now(), last_error = $2, failure_reason = $3, reply_code = $4,
           checks_started_at = now(), checks_done = 0, check_errors = 0, next_check_at = ${inMs('$5')}
       WHERE id = $1`,
      [id, error, failure.reason, failure.replyCode, this.#settings.sentChecks[0]],
    );
  }

  async #markSent(client: Queryable, id: string, confirmedBy: OutboxEmail['confirmedBy']): Promise<void> {
    // After a resend, an earlier unclear attempt may have gone out too. Keep looking for its copy.
    const { rows } = await client.query(
      `SELECT count(*) FILTER (WHERE outcome IS DISTINCT FROM 'not-accepted') > 1 AS keep_looking
       FROM nodemailer_outbox.attempts WHERE email_id = $1`,
      [id],
    );
    await client.query(
      `UPDATE nodemailer_outbox.emails
       SET state = 'sent', sent_at = now(), confirmed_by = $2, lease_until = NULL, due_at = NULL,
           last_error = NULL, failure_reason = NULL, reply_code = NULL,
           checks_started_at = now(), checks_done = 0, check_errors = 0, next_check_at = ${inMs('$3')}
       WHERE id = $1`,
      [id, confirmedBy, rows[0].keep_looking ? this.#settings.sentChecks[0] : null],
    );
    await closeAlerts(client, id);
    // One row per email would pile up in apps that never handle it.
    await client.query(
      `INSERT INTO nodemailer_outbox.alerts (kind, email_id)
       SELECT 'sent', $1::uuid WHERE $2::boolean OR EXISTS (
         SELECT 1 FROM nodemailer_outbox.control WHERE sent_handler_seen_at > now() - ${SENT_HANDLER_MEMORY}
       )`,
      [id, this.#settings.handlesSent()],
    );
  }

  async #transaction<T>(work: (client: DatabaseClient) => Promise<T>): Promise<T> {
    const client = await this.#db.connect();
    // pg emits 'error' when the connection dies. The running query rejects too, and that is handled.
    const ignore = () => {};
    client.on('error', ignore);
    let broken = false;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw error;
    } finally {
      client.removeListener('error', ignore);
      client.release(broken);
    }
  }
}

/** Locks the row until the transaction ends, so decisions about one email happen one after the other. */
async function lock(client: Queryable, id: string): Promise<EmailRow | null> {
  const { rows } = await client.query(
    `SELECT ${EMAIL} FROM nodemailer_outbox.emails WHERE id = $1::uuid FOR UPDATE`,
    [id],
  );
  return firstEmail(rows);
}

async function requeue(client: Queryable, id: string): Promise<EmailRow> {
  const { rows } = await client.query(
    `UPDATE nodemailer_outbox.emails
     SET state = 'queued', due_at = now(), failures = 0, lease_until = NULL, next_check_at = NULL
     WHERE id = $1 RETURNING ${EMAIL}`,
    [id],
  );
  await closeAlerts(client, id);
  return firstEmail(rows)!;
}

/** True if an attempt before this one was unclear. Then a refusal doesn't prove that the email was not accepted. */
async function mayHaveGoneOutBefore(client: Queryable, id: string, attempt: number): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM nodemailer_outbox.attempts
     WHERE email_id = $1 AND attempt < $2 AND outcome IS DISTINCT FROM 'not-accepted' LIMIT 1`,
    [id, attempt],
  );
  return rows.length > 0;
}

/** The owner has decided, or the question answered itself. An old alert would only confuse. */
async function closeAlerts(client: Queryable, id: string): Promise<void> {
  await client.query(
    `UPDATE nodemailer_outbox.alerts SET handled_at = now()
     WHERE email_id = $1 AND kind IN ('unknown', 'failed') AND handled_at IS NULL`,
    [id],
  );
}

async function pause(client: Queryable, reason: string, detail: string): Promise<void> {
  const { rows } = await client.query(
    `UPDATE nodemailer_outbox.control SET paused_at = now(), pause_reason = $1, pause_detail = $2
     WHERE paused_at IS NULL RETURNING paused_at`,
    [reason, detail],
  );
  // Several workers can run into the same problem. Only the first one tells the owner.
  if (rows.length > 0) await addAlert(client, 'paused', null, { reason, detail, since: rows[0].paused_at });
}

/** Adds an alert unless the same one, handled or not, already exists. */
async function addAlert(client: Queryable, kind: AlertKind, emailId: string | null, details: object = {}): Promise<void> {
  await client.query(
    `INSERT INTO nodemailer_outbox.alerts (kind, email_id, details)
     SELECT $1::text, $2::uuid, $3::jsonb
     WHERE $1::text IN ('paused', 'failed') OR NOT EXISTS (
       SELECT 1 FROM nodemailer_outbox.alerts WHERE kind = $1::text AND email_id = $2::uuid AND details = $3::jsonb
     )`,
    [kind, emailId, JSON.stringify(details)],
  );
}

async function saveCopies(client: Queryable, email: EmailRow, copies: SentCopy[]): Promise<void> {
  const perAttempt = new Map<number, number>();
  for (const copy of copies) {
    const attempt = copy.attempt !== null && copy.attempt <= email.attempt ? copy.attempt : email.attempt;
    perAttempt.set(attempt, (perAttempt.get(attempt) ?? 0) + 1);
  }
  for (const [attempt, count] of perAttempt) {
    // greatest(): a copy the owner deleted since the last look still went out.
    await client.query(
      `UPDATE nodemailer_outbox.attempts SET sent_copies = greatest(sent_copies, $3) WHERE email_id = $1 AND attempt = $2`,
      [email.id, attempt, count],
    );
  }
}

/** Counts copies that certainly went out: seen in Sent, or accepted by the server. */
async function reportDuplicates(client: Queryable, id: string): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT attempt, greatest(sent_copies, CASE WHEN outcome = 'accepted' THEN 1 ELSE 0 END) AS copies
     FROM nodemailer_outbox.attempts WHERE email_id = $1 AND (sent_copies > 0 OR outcome = 'accepted')
     ORDER BY attempt`,
    [id],
  );
  const copies = rows.reduce((sum, row) => sum + row.copies, 0);
  if (copies < 2) return false;
  await addAlert(client, 'duplicate', id, { copies, attempts: rows.map((row) => row.attempt) });
  return true;
}

function firstEmail(rows: any[]): EmailRow | null {
  return rows[0]?.email ?? null;
}

function requireState(email: EmailRow | null, id: string, allowed: EmailState[], action: string): EmailRow {
  if (!email) throw new OutboxError('NOT_FOUND', `There is no email with id ${id}`);
  if (!allowed.includes(email.state)) {
    const states = allowed.map((state) => `"${state}"`).join(' or ');
    throw new OutboxError('WRONG_STATE', `Can't ${action} email ${id}: it is "${email.state}", not ${states}`);
  }
  return email;
}

export function toEmail(row: EmailRow): OutboxEmail {
  const date = (value: string | null) => (value === null ? null : new Date(value));
  return {
    id: row.id,
    key: row.key,
    state: row.state,
    from: row.from_address,
    to: row.to_address,
    subject: row.subject,
    messageId: row.message_id,
    attempt: row.attempt,
    error: row.last_error,
    failure: row.failure_reason === null ? null : { reason: row.failure_reason, replyCode: row.reply_code },
    retryAt: row.state === 'failed' ? date(row.due_at) : null,
    sentAt: date(row.sent_at),
    confirmedBy: row.confirmed_by,
    unknownSince: row.state === 'unknown' ? date(row.unknown_since) : null,
    sentCheck:
      row.last_check_result === null
        ? null
        : { result: row.last_check_result, at: new Date(row.last_check_at!), error: row.last_check_error },
    createdAt: new Date(row.created_at),
  };
}
