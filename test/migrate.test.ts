/** migrate() on a database that 0.1.0 made. support/outbox-0.1.0.sql says where it comes from. */
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { expect, it } from 'vitest';
import { pause, setup, waitFor } from './support/setup.ts';
import type { TestSetup } from './support/setup.ts';

const TABLES = { emails: 'id', attempts: 'email_id, attempt', alerts: 'id', control: 'only_row' };

async function setupWith010(cleanup: Parameters<typeof setup>[0]): Promise<TestSetup> {
  const t = await setup(cleanup);
  await t.pool.query('DROP SCHEMA nodemailer_outbox CASCADE');
  // The dump changes settings of its connection, so it gets one of its own.
  const client = new pg.Client({ connectionString: t.url });
  await client.connect();
  await client.query(await readFile('test/support/outbox-0.1.0.sql', 'utf8'));
  await client.end();
  return t;
}

async function allRows({ pool }: TestSetup): Promise<Record<keyof typeof TABLES, any[]>> {
  const rows: Record<string, any[]> = {};
  for (const [table, order] of Object.entries(TABLES)) {
    rows[table] = (await pool.query(`SELECT to_jsonb(t) AS row FROM nodemailer_outbox.${table} t ORDER BY ${order}`)).rows.map((r) => r.row);
  }
  return rows as Record<keyof typeof TABLES, any[]>;
}

/** Columns, constraints, indexes and comments, but not the order of the columns. */
async function structure({ pool }: TestSetup): Promise<string[]> {
  const { rows } = await pool.query(`
    SELECT concat_ws(' ', table_name, column_name, data_type, is_nullable, column_default) AS line
    FROM information_schema.columns WHERE table_schema = 'nodemailer_outbox'
    UNION ALL SELECT concat_ws(' ', conrelid::regclass, conname, pg_get_constraintdef(oid))
    FROM pg_constraint WHERE connamespace = 'nodemailer_outbox'::regnamespace
    UNION ALL SELECT indexdef FROM pg_indexes WHERE schemaname = 'nodemailer_outbox'
    UNION ALL SELECT concat_ws(' ', objoid::regclass, objsubid, description)
    FROM pg_description JOIN pg_class ON pg_class.oid = objoid WHERE relnamespace = 'nodemailer_outbox'::regnamespace
    ORDER BY 1`);
  return rows.map((r) => r.line);
}

const states = async (t: TestSetup) =>
  Object.fromEntries((await t.pool.query('SELECT key, state, attempt FROM nodemailer_outbox.emails')).rows.map((r) => [r.key, `${r.state} ${r.attempt}`]));

const BEFORE = {
  queued: 'queued 0',
  'queued after a refused login': 'queued 1',
  'queued, a resend': 'queued 1',
  sending: 'sending 1',
  sent: 'sent 1',
  'sent, found in Sent': 'sent 1',
  'sent, says the owner': 'sent 1',
  'failed for good': 'failed 1',
  'failed, retried later': 'failed 1',
  'unknown, still checking': 'unknown 1',
  'unknown, owner not told yet': 'unknown 1',
};

it.concurrent('keeps every row as it was', async ({ onTestFinished }) => {
  const t = await setupWith010(onTestFinished);
  expect(await states(t)).toEqual(BEFORE); // the fixture has every state
  const before = await allRows(t);
  await t.outbox.migrate();
  expect(await allRows(t)).toEqual({
    emails: before.emails.map((email) => ({ ...email, failure_reason: null, reply_code: null })),
    attempts: before.attempts,
    alerts: before.alerts,
    control: before.control.map((control) => ({ ...control, schema_version: 2, sent_handler_seen_at: null })),
  });
});

it.concurrent('ends up with the same tables as an empty database', async ({ onTestFinished }) => {
  const [old, empty] = await Promise.all([setupWith010(onTestFinished), setup(onTestFinished)]);
  expect(await structure(old)).not.toEqual(await structure(empty));
  await old.outbox.migrate();
  expect(await structure(old)).toEqual(await structure(empty));
});

it.concurrent('can run from several processes at once, and again', async ({ onTestFinished }) => {
  const t = await setupWith010(onTestFinished);
  await Promise.all([t.outbox, t.createWorker(), t.createWorker(), t.createWorker()].map((o) => o.migrate()));
  const once = await allRows(t);
  await t.outbox.migrate();
  expect(await allRows(t)).toEqual(once);
});

it.concurrent('waits for nothing once the database is up to date', async ({ onTestFinished }) => {
  // Every start of an app calls it. It must not wait for a transaction that is queueing an email.
  const t = await setupWith010(onTestFinished);
  await t.outbox.migrate();
  const client = await t.pool.connect();
  await client.query('BEGIN');
  await client.query(`UPDATE nodemailer_outbox.control SET paused_at = paused_at`);
  await client.query(`LOCK TABLE nodemailer_outbox.alerts, nodemailer_outbox.control IN ROW EXCLUSIVE MODE`);
  const upgraded = t.outbox.migrate().then(() => 'done');
  expect(await Promise.race([upgraded, pause(3000)])).toBe('done');
  await client.query('ROLLBACK');
  client.release();
});

it.concurrent.for(['emails', 'alerts', 'control'])('changes nothing when it is killed after changing "%s", and works the next time', async (table, { onTestFinished }) => {
  const t = await setupWith010(onTestFinished);
  const [before, tables] = [await allRows(t), await structure(t)];
  // Makes the upgrade stop right after it has changed this table.
  const client = await t.pool.connect();
  await client.query('SELECT pg_advisory_lock(1)');
  await client.query(`
    CREATE FUNCTION stop_here() RETURNS event_trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_event_trigger_ddl_commands() WHERE object_identity = 'nodemailer_outbox.${table}') THEN
        PERFORM pg_advisory_lock(1);
      END IF;
    END $$;
    CREATE EVENT TRIGGER stop_here ON ddl_command_end WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION stop_here();`);
  const killed = t.outbox.migrate().then(() => 'done', () => 'killed');
  const stopped = `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`;
  const pid = await waitFor(async () => (await t.pool.query(stopped)).rows[0]?.pid, 'the upgrade to get there');
  await t.pool.query('SELECT pg_terminate_backend($1)', [pid]);
  expect(await killed).toBe('killed');
  await client.query('DROP EVENT TRIGGER stop_here');
  await client.query('SELECT pg_advisory_unlock(1)');
  client.release();

  expect(await allRows(t)).toEqual(before);
  expect(await structure(t)).toEqual(tables);
  await t.outbox.migrate();
  expect(await states(t)).toEqual(BEFORE);
});

it.concurrent('does not deadlock with workers that are running', async ({ onTestFinished }) => {
  // Workers lock emails before alerts when they save a result, and the other way round when they take an alert.
  const t = await setupWith010(onTestFinished);
  const [saving, alerting] = [await t.pool.connect(), await t.pool.connect()];
  const lock = (table: string) => `LOCK TABLE nodemailer_outbox.${table} IN ROW EXCLUSIVE MODE`;
  await saving.query('BEGIN');
  await saving.query(lock('emails'));
  await alerting.query('BEGIN');
  await alerting.query(lock('alerts'));
  const upgraded = t.outbox.migrate().then(() => 'done', (error) => error.message);
  await waitFor(async () => (await t.pool.query(`SELECT 1 FROM pg_locks WHERE NOT granted AND mode = 'AccessExclusiveLock'`)).rows[0], 'the upgrade to wait');
  const alert = alerting.query(lock('emails')).then(() => 'done', (error) => error.message);
  await pause(50);
  await saving.query('COMMIT');
  expect(await alert).toBe('done');
  await alerting.query('COMMIT');
  expect(await upgraded).toBe('done');
  saving.release();
  alerting.release();
});

it.concurrent('a worker does nothing until it has run', async ({ onTestFinished }) => {
  // It could send an email, and then not be able to save the result.
  const t = await setupWith010(onTestFinished);
  await t.pool.query(`UPDATE nodemailer_outbox.control SET paused_at = NULL`);
  t.outbox.start();
  await waitFor(() => t.errors.find((e) => e.message.includes('migrate()')), 'the error event');
  await pause(300);
  expect(await states(t)).toEqual(BEFORE);
  expect(t.mailbox.smtp.counts.connections).toBe(0);

  await t.outbox.migrate();
  await waitFor(async () => (await states(t)).queued === 'sent 1', 'the worker to go on');
});

it.concurrent('the pause survives, and then every email goes on where it was', async ({ onTestFinished }) => {
  const t = await setupWith010(onTestFinished);
  await t.outbox.migrate();
  t.outbox.start();
  await waitFor(() => t.events.find((e) => e.name === 'paused'), 'the old "paused" event');
  expect(await t.outbox.paused()).toMatchObject({ reason: 'login', since: expect.any(Date) });
  await pause(200);
  expect(t.mailbox.smtp.counts.connections).toBe(0);

  await t.pool.query(`UPDATE nodemailer_outbox.emails SET lease_until = now() WHERE state = 'sending'`);
  await t.pool.query(`UPDATE nodemailer_outbox.emails SET next_check_at = now() WHERE next_check_at IS NOT NULL`);
  await t.pool.query(`UPDATE nodemailer_outbox.emails SET due_at = now() WHERE due_at IS NOT NULL`);
  await t.outbox.resume();
  const after = {
    ...BEFORE,
    queued: 'sent 1',
    'queued after a refused login': 'sent 2',
    'queued, a resend': 'sent 2',
    'failed, retried later': 'sent 2',
    sending: 'unknown 1',
  };
  const keys = (name: string) => t.events.filter((e) => e.name === name).map((e) => e.args[0].key).sort();
  await waitFor(() => keys('unknown').length === 3 && keys('sent').length === 4 && keys('failed').length === 1, 'all events');
  await pause(300);
  expect(await states(t)).toEqual(after);
  expect(keys('unknown')).toEqual(['sending', 'unknown, owner not told yet', 'unknown, still checking']);
  // Not for the emails that were sent before there was such an event.
  expect(keys('sent')).toEqual(['failed, retried later', 'queued', 'queued after a refused login', 'queued, a resend']);
  expect(keys('failed')).toEqual(['failed for good']);
  expect(t.mailbox.accepted).toHaveLength(4);
});
