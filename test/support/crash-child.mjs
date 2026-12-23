/**
 * A worker process that a test can kill at an exact step. It runs the built library from dist/.
 * Before and after each interesting database step it tells the parent and waits for "go on".
 */
import pg from 'pg';
import nodemailer from 'nodemailer';
import { createOutbox } from '../../dist/index.js';

const { url, task, emailId, settings } = JSON.parse(process.argv[2]);
const pool = new pg.Pool({ connectionString: url, max: 5 });
pool.on('error', () => {});

let lastId = 0;
const waiting = new Map();
process.on('message', ({ id }) => waiting.get(id)?.());
process.on('disconnect', () => process.exit()); // the test is over
function step(name) {
  const id = ++lastId;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    process.send({ id, step: name });
  });
}

/** Names a transaction after the statement that makes it interesting. Others are only polling. */
const KINDS = [
  ['claim', "SET state = 'sending'"],
  ['save result', 'SET finished_at = now()'],
  ['lease expired', 'The worker never reported back'],
  ['save Sent check', 'last_check_result = $2'],
  ['resend', "SET state = 'queued', due_at = now(), failures = 0"],
  ['alert handled', 'SET handled_at = now() WHERE id'],
  ['cancel', "SET state = 'cancelled'"],
  ['answer "sent"', "SET state = 'sent'"], // elsewhere it follows one of the statements above
  ['note the "sent" handler', 'SET sent_handler_seen_at = now()'],
];
const kindOf = (sql, rows) => KINDS.find(([kind, text]) => sql.includes(text) && (kind !== 'claim' || rows.length > 0))?.[0];

const db = {
  async query(sql, params) {
    const kind = kindOf(sql, []);
    if (kind) await step(`${kind}: before`);
    const result = await pool.query(sql, params);
    if (kind) await step(`${kind}: after`);
    return result;
  },
  async connect() {
    const client = await pool.connect();
    let kind;
    let statements = 0;
    return {
      on: (...args) => client.on(...args),
      removeListener: (...args) => client.removeListener(...args),
      release: (destroy) => client.release(destroy),
      async query(sql, params) {
        if (kind && sql === 'COMMIT') await step(`${kind}: before commit`);
        const result = await client.query(sql, params);
        kind ??= kindOf(sql, result.rows);
        if (kind) await step(sql === 'COMMIT' ? `${kind}: after commit` : `${kind}: after statement ${++statements}`);
        return result;
      },
    };
  },
};

if (task === 'plain') await plainWorker();
else {
  const canSend = async () => {
    await step('canSend');
    return true;
  };
  const outbox = createOutbox({ ...settings, db, canSend });
  outbox.on('unknown', () => step('unknown handler'));
  outbox.on('sent', () => step('sent handler'));
  outbox.on('error', () => {});
  if (task === 'resend') await outbox.resolve(emailId, 'resend');
  if (task === 'close') await outbox.resolve(emailId, 'sent');
  if (task === 'cancel') await outbox.cancel(emailId);
  outbox.start();
}

/**
 * The comparison: a job queue with plain Nodemailer and simple retries. It is a decent one. Jobs are
 * locked while they run, so workers don't collide, and a job survives a crash and is run again.
 */
async function plainWorker() {
  const transport = nodemailer.createTransport(settings.transport);
  for (;;) {
    const client = await pool.connect();
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM jobs WHERE NOT done ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED');
    if (rows[0]) {
      const { id } = rows[0];
      for (let tries = 1; tries <= 3; tries++) {
        try {
          await transport.sendMail({
            from: 'owner@example.test',
            to: 'customer@example.test',
            subject: 'Your invoice',
            text: 'Hello',
            headers: { 'X-Outbox-Id': String(id) },
          });
          await client.query('UPDATE jobs SET done = true, sent = true WHERE id = $1', [id]);
          await step('save result: after statement 1');
          break;
        } catch {
          if (tries === 3) await client.query('UPDATE jobs SET done = true WHERE id = $1', [id]);
          else await new Promise((resolve) => setTimeout(resolve, 20));
        }
      }
    }
    await client.query('COMMIT');
    client.release();
    if (!rows[0]) await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
