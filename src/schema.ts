import type { Queryable } from './types.ts';

/** The version `schemaSql` brings a database to. Workers refuse to run on an older one. */
export const SCHEMA_VERSION = 2;

/** The tables of 0.1.0. Databases with them exist, so change them only by adding a step below. */
const version1 = `
CREATE SCHEMA IF NOT EXISTS nodemailer_outbox;

CREATE TABLE IF NOT EXISTS nodemailer_outbox.emails (
  id                uuid PRIMARY KEY,
  key               text NOT NULL UNIQUE,
  message_id        text NOT NULL,
  from_address      text NOT NULL,
  to_address        text NOT NULL,
  subject           text NOT NULL,
  html              text,
  text              text,
  in_reply_to       text,
  reference_ids     jsonb NOT NULL DEFAULT '[]',
  attachments       jsonb NOT NULL DEFAULT '[]',

  state             text NOT NULL DEFAULT 'queued'
                    CHECK (state IN ('queued', 'sending', 'sent', 'failed', 'unknown')),
  attempt           integer NOT NULL DEFAULT 0,
  failures          integer NOT NULL DEFAULT 0,
  due_at            timestamptz DEFAULT now(),
  lease_until       timestamptz,
  last_error        text,
  sent_at           timestamptz,
  confirmed_by      text CHECK (confirmed_by IN ('smtp', 'sent-folder', 'owner')),
  unknown_since     timestamptz,

  checks_started_at timestamptz,
  checks_done       integer NOT NULL DEFAULT 0,
  check_errors      integer NOT NULL DEFAULT 0,
  next_check_at     timestamptz,
  last_check_at     timestamptz,
  last_check_result text CHECK (last_check_result IN ('found', 'not-found', 'error')),
  last_check_error  text,

  created_at        timestamptz NOT NULL DEFAULT now()
);
COMMENT ON COLUMN nodemailer_outbox.emails.due_at IS
  'When a queued or failed email is next due. NULL on a failed email means no automatic retry.';

CREATE INDEX IF NOT EXISTS emails_due ON nodemailer_outbox.emails (due_at) WHERE state IN ('queued', 'failed');
CREATE INDEX IF NOT EXISTS emails_lease ON nodemailer_outbox.emails (lease_until) WHERE state = 'sending';
CREATE INDEX IF NOT EXISTS emails_check ON nodemailer_outbox.emails (next_check_at) WHERE next_check_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS nodemailer_outbox.attempts (
  email_id    uuid NOT NULL REFERENCES nodemailer_outbox.emails ON DELETE CASCADE,
  attempt     integer NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  outcome     text CHECK (outcome IN ('accepted', 'not-accepted', 'unclear')),
  detail      text,
  sent_copies integer NOT NULL DEFAULT 0,
  PRIMARY KEY (email_id, attempt)
);
COMMENT ON COLUMN nodemailer_outbox.attempts.finished_at IS
  'When the worker reported a result. Stays NULL if it never did, for example because it crashed.';

CREATE TABLE IF NOT EXISTS nodemailer_outbox.alerts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL CHECK (kind IN ('unknown', 'failed', 'duplicate', 'paused')),
  email_id   uuid REFERENCES nodemailer_outbox.emails ON DELETE CASCADE,
  details    jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  due_at     timestamptz NOT NULL DEFAULT now(),
  tries      integer NOT NULL DEFAULT 0,
  handled_at timestamptz
);
CREATE INDEX IF NOT EXISTS alerts_due ON nodemailer_outbox.alerts (due_at) WHERE handled_at IS NULL;
CREATE INDEX IF NOT EXISTS alerts_email ON nodemailer_outbox.alerts (email_id);

CREATE TABLE IF NOT EXISTS nodemailer_outbox.control (
  only_row       boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  schema_version integer NOT NULL DEFAULT 1,
  paused_at      timestamptz,
  pause_reason   text CHECK (pause_reason IN ('login', 'limit', 'blocked')),
  pause_detail   text
);
INSERT INTO nodemailer_outbox.control DEFAULT VALUES ON CONFLICT DO NOTHING;
`;

/** 0.2.0: cancelled emails, a structured failure, and the "sent" event. */
const version2 = `
-- Workers of 0.1.0 may be running. They lock emails and alerts in both orders, so waiting for one
-- table while holding another could end in a deadlock. Take all of them quickly, or let go and try again.
LOOP
  BEGIN
    SET LOCAL lock_timeout = '200ms';
    LOCK TABLE nodemailer_outbox.emails, nodemailer_outbox.alerts, nodemailer_outbox.control IN ACCESS EXCLUSIVE MODE;
    EXIT;
  EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
    PERFORM pg_sleep(0.2);
  END;
END LOOP;
PERFORM set_config('lock_timeout', previous_lock_timeout, true);

ALTER TABLE nodemailer_outbox.emails
  DROP CONSTRAINT emails_state_check,
  ADD CONSTRAINT emails_state_check
    CHECK (state IN ('queued', 'sending', 'sent', 'failed', 'unknown', 'cancelled')),
  ADD COLUMN failure_reason text
    CHECK (failure_reason IN ('recipient', 'sender', 'content', 'attachment', 'connection', 'other')),
  ADD COLUMN reply_code integer;

ALTER TABLE nodemailer_outbox.alerts
  DROP CONSTRAINT alerts_kind_check,
  ADD CONSTRAINT alerts_kind_check CHECK (kind IN ('unknown', 'failed', 'duplicate', 'paused', 'sent'));

ALTER TABLE nodemailer_outbox.control ADD COLUMN sent_handler_seen_at timestamptz;
COMMENT ON COLUMN nodemailer_outbox.control.sent_handler_seen_at IS
  'When a worker with a "sent" handler last ran. Without a recent one, no "sent" events are saved.';

UPDATE nodemailer_outbox.control SET schema_version = 2;
`;

/**
 * Creates the tables, or upgrades those of an older version. Safe to run more than once, and from
 * several processes at the same time.
 *
 * Sent as one query without parameters, Postgres runs all of it in a single transaction. So a crash
 * in the middle changes nothing. If there is nothing to do, it locks no table, because every start
 * of an app runs it while other processes may be sending.
 */
export const schemaSql = `
SELECT pg_advisory_xact_lock(7263548190);

DO $outbox$
DECLARE
  version integer := 0;
  previous_lock_timeout text := current_setting('lock_timeout');
BEGIN
  IF to_regclass('nodemailer_outbox.control') IS NOT NULL THEN
    version := (SELECT max(schema_version) FROM nodemailer_outbox.control);
  END IF;
IF version < 1 THEN
${version1}
END IF;
IF version < 2 THEN
${version2}
END IF;
END
$outbox$;
`;

export async function migrate(db: Queryable): Promise<void> {
  await db.query(schemaSql);
}
