/**
 * Tries the library with real Gmail, and kills it at the two worst moments. For development only, it
 * is not in the npm package. Every email goes from GMAIL_USER to EXPERIMENT_TO in .env.
 *
 *   node scripts/gmail-crash-test.ts send                         a normal send
 *   node scripts/gmail-crash-test.ts send --kill after-accepted   dies after Gmail said yes, before that is saved
 *   node scripts/gmail-crash-test.ts send --kill before-smtp      dies after `sending` is saved, before connecting
 *   node scripts/gmail-crash-test.ts worker                       the restart: a new process deals with what is left
 *   node scripts/gmail-crash-test.ts resend                       answers an `unknown` email with "resend"
 *   node scripts/gmail-crash-test.ts status                       what the database and the Sent folder say
 *   node scripts/gmail-crash-test.ts reset                        forgets all test emails
 *
 * It asks before it sends anything. It keeps its emails in their own database on the Postgres from
 * compose.yaml, which forgets everything when the container stops.
 *
 * Needs a Node version that runs TypeScript files directly (22.18+ or 24+).
 */
import { randomBytes } from 'node:crypto';
import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { Credentials } from '../src/auth.ts';
import { createOutbox, migrate, OutboxError } from '../src/index.ts';
import type { Database, Outbox } from '../src/index.ts';
import { checkSentFolder } from '../src/sent-folder.ts';

/** Much shorter than the defaults, so an unclear email is settled in about a minute, not in 75. */
const TIMES = { pollMs: 500, sendTimeoutMs: 30_000, leaseMs: 45_000, sentChecks: [5_000, 15_000, 30_000] };
const GIVE_UP_MS = 5 * 60_000;
const SCRIPT = 'node scripts/gmail-crash-test.ts';

type KillPoint = 'after-accepted' | 'before-smtp';

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    kill: { type: 'string' },
    /** Does not ask before sending. Needed without a terminal. */
    yes: { type: 'boolean', default: false },
    /** How many seconds to keep the worker running after the alert, to see that it doesn't resend. */
    watch: { type: 'string', default: '60' },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

try {
  process.loadEnvFile('.env');
} catch {
  fail('No .env file found. Copy .env.example to .env and fill it in.');
}

function setting(name: string, fallback?: string): string {
  const value = process.env[name]?.trim() || fallback;
  if (!value) fail(`${name} is missing in .env (see .env.example).`);
  return value;
}

const from = setting('GMAIL_USER');
const to = setting('EXPERIMENT_TO');
const auth = { user: from, pass: setting('GMAIL_APP_PASSWORD').replace(/\s+/g, '') };
const smtpPort = Number(setting('SMTP_PORT', '465'));
const imapPort = Number(setting('IMAP_PORT', '993'));
const transport = { host: setting('SMTP_HOST', 'smtp.gmail.com'), port: smtpPort, secure: smtpPort === 465, auth };
const imap = { host: setting('IMAP_HOST', 'imap.gmail.com'), port: imapPort, secure: imapPort === 993, auth };

const say = (line: string) => console.log(`${new Date().toLocaleTimeString('en-GB')}  ${line}`);

// ---- The kill --------------------------------------------------------------------------------

/** Ends this process at once, like `Stop-Process -Force`. No cleanup code runs. */
function die(reason: string): never {
  writeSync(1, `\n${reason}\nKilling this process (${process.pid}) now. Next: ${SCRIPT} worker\n`);
  process.kill(process.pid, 'SIGKILL');
  for (;;); // never let the library take another step
}

/** The pool, except that this process dies at the chosen database step. */
function databaseThatKills(pool: pg.Pool, killAt: KillPoint): Database {
  return {
    query: (sql, params) => pool.query(sql, params),
    async connect() {
      const client = await pool.connect();
      let claimed = false;
      return {
        on: (event, listener) => client.on(event, listener),
        removeListener: (event, listener) => client.removeListener(event, listener),
        release: (destroy) => client.release(destroy),
        async query(sql, params) {
          // The first statement that saves the result of an attempt. It has not run yet.
          if (killAt === 'after-accepted' && sql.includes('SET finished_at = now()')) {
            const [, , outcome, detail] = params as string[];
            if (outcome === 'accepted') die(`The server accepted the email: ${detail}\nThe database still says "sending".`);
            say(`Not killed, because the server did not accept the email (${outcome}): ${detail}`);
          }
          const result = await client.query(sql, params);
          if (sql.includes("SET state = 'sending'") && result.rows.length > 0) claimed = true;
          if (killAt === 'before-smtp' && claimed && sql === 'COMMIT') {
            die('The email is saved as "sending". No connection to the mail server was opened.');
          }
          return result;
        },
      };
    },
  };
}

// ---- Database --------------------------------------------------------------------------------

async function openDatabase(): Promise<pg.Pool> {
  const url = new URL(setting('GMAIL_TEST_DATABASE_URL', 'postgres://postgres:postgres@127.0.0.1:54329/outbox_gmail_test'));
  const name = url.pathname.slice(1);
  const server = new pg.Client({ connectionString: new URL('/postgres', url).href });
  await server.connect().catch(() => fail('Postgres is not running. Start Docker Desktop, then: docker compose up -d --wait'));
  const { rows } = await server.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (rows.length === 0) await server.query(`CREATE DATABASE ${pg.escapeIdentifier(name)}`);
  await server.end();

  const pool = new pg.Pool({ connectionString: url.href });
  pool.on('error', (error) => say(`Database: ${error.message}`));
  await migrate(pool);
  return pool;
}

interface TestEmail {
  id: string;
  message_id: string;
  subject: string;
  state: string;
  attempt: number;
  due_at: Date | null;
  lease_until: Date | null;
  confirmed_by: string | null;
  checks_done: number;
  last_check_result: string | null;
  next_check_at: Date | null;
  last_error: string | null;
  owner_told: boolean;
  paused: boolean;
}

/** There is never more than one unfinished test email, and it is the newest. */
async function newest(pool: pg.Pool): Promise<TestEmail | undefined> {
  const { rows } = await pool.query(
    `SELECT e.*,
       EXISTS (SELECT 1 FROM nodemailer_outbox.alerts a WHERE a.email_id = e.id AND a.kind = 'unknown'
                 AND a.handled_at IS NOT NULL AND a.details->>'attempt' = e.attempt::text) AS owner_told,
       EXISTS (SELECT 1 FROM nodemailer_outbox.control WHERE paused_at IS NOT NULL) AS paused
     FROM nodemailer_outbox.emails e ORDER BY created_at DESC LIMIT 1`,
  );
  return rows[0];
}

function describe(email: TestEmail): string {
  const parts = [`${email.state}, attempt ${email.attempt}`];
  if (email.state === 'sending') parts.push(`lease until ${email.lease_until?.toLocaleTimeString('en-GB')}`);
  if (email.confirmed_by) parts.push(`confirmed by ${email.confirmed_by}`);
  // During a new attempt these are still about the one before.
  if (email.state !== 'sending' && email.checks_done > 0) parts.push(`Sent folder check ${email.checks_done}: ${email.last_check_result}`);
  if (email.state !== 'sending' && email.last_error) parts.push(email.last_error);
  return parts.join(' | ');
}

/** True once the library will do nothing more by itself. */
function settled(email: TestEmail): boolean {
  if (email.paused) return true;
  if (email.state === 'sent') return email.next_check_at === null;
  if (email.state === 'unknown') return email.owner_told;
  return email.state === 'failed' && email.due_at === null;
}

// ---- Commands --------------------------------------------------------------------------------

async function confirmSending(what: string): Promise<void> {
  console.log(`${what} from ${from} to ${to} through ${transport.host}.`);
  if (flags.yes) return;
  if (!process.stdin.isTTY) fail('Add --yes to send without being asked.');
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question('Is that your own address? Type "send" to continue: ');
  prompt.close();
  if (answer.trim().toLowerCase() !== 'send') fail('Nothing was sent.');
}

function openOutbox(db: Database): Outbox {
  const outbox = createOutbox({ db, transport, imap, ...TIMES });
  outbox.on('unknown', (email) => say(`*** ALERT "unknown": did "${email.subject}" reach ${email.to}? The library can't tell. ***`));
  outbox.on('duplicate', (_email, { copies }) => say(`*** ALERT "duplicate": ${copies} copies went out. ***`));
  outbox.on('failed', (email) => say(`*** ALERT "failed": ${email.error} ***`));
  outbox.on('paused', ({ reason, detail }) => say(`*** ALERT "paused" (${reason}): ${detail} ***`));
  outbox.on('error', (error) => say(`Error: ${error.message}`));
  return outbox;
}

/** Runs a worker until the newest email is settled, and prints every change. */
async function runWorker(pool: pg.Pool, outbox: Outbox): Promise<TestEmail> {
  outbox.start();
  const giveUpAt = Date.now() + GIVE_UP_MS;
  let last = '';
  let email: TestEmail;
  for (;;) {
    email = (await newest(pool))!;
    if (describe(email) !== last) say((last = describe(email)));
    if (settled(email)) break;
    if (Date.now() > giveUpAt) {
      say('Still not settled after 5 minutes, stopping.');
      break;
    }
    await sleep(200);
  }
  await outbox.stop();
  if (email.paused) say(`Sending is paused. Fix the cause, then run "${SCRIPT} reset" and start this test again.`);
  return email;
}

async function send(pool: pg.Pool): Promise<void> {
  const killAt = flags.kill;
  if (killAt !== undefined && killAt !== 'after-accepted' && killAt !== 'before-smtp') {
    fail('--kill must be "after-accepted" or "before-smtp".');
  }
  const previous = await newest(pool);
  if (previous && (previous.state !== 'sent' || !settled(previous))) {
    fail(`"${previous.subject}" is not finished (${previous.state}). Finish it with "worker" or "resend", or forget it with "reset".`);
  }
  await confirmSending(killAt === 'before-smtp' ? 'This prepares one email, and dies before sending it,' : 'This sends one real email');

  const code = randomBytes(4).toString('hex');
  const outbox = openOutbox(killAt ? databaseThatKills(pool, killAt) : pool);
  const { subject } = await outbox.send({
    key: code,
    from,
    to,
    subject: `Outbox test ${code} (${killAt ? `killed ${killAt}` : 'normal'})`,
    text: `Test email of nodemailer-outbox. Exactly one copy of ${code} should arrive.`,
  });
  say(`Saved "${subject}"`);
  await runWorker(pool, outbox);
  await status(pool);
}

async function worker(pool: pg.Pool): Promise<void> {
  const email = await newest(pool);
  if (!email) fail('There is no test email yet. Start with "send".');
  say(`Worker started, process ${process.pid}. Email: "${email.subject}"`);
  // Only an email that is certainly not accepted can be sent from here.
  if (email.state === 'queued' || email.state === 'failed') await confirmSending('This email was not accepted yet. The worker sends it');

  const after = await runWorker(pool, openOutbox(pool));
  if (after.state === 'unknown' && !after.paused) {
    const seconds = Number(flags.watch);
    say(`The worker now runs for ${seconds} more seconds, to see that it does not resend.`);
    const outbox = openOutbox(pool);
    outbox.start();
    await sleep(seconds * 1000);
    await outbox.stop();
    const later = (await newest(pool))!;
    say(later.state === 'unknown' && later.attempt === after.attempt ? `No resend: ${describe(later)}` : `CHANGED: ${describe(later)}`);
    console.log(`\nYour answer decides now. To choose "resend": ${SCRIPT} resend`);
  }
  await status(pool);
}

async function resend(pool: pg.Pool): Promise<void> {
  const email = await newest(pool);
  if (email?.state !== 'unknown') fail(`There is no unknown email to resend${email ? `, the newest one is "${email.state}"` : ''}.`);
  await confirmSending(`This resends "${email.subject}"`);
  const outbox = openOutbox(pool);
  const answer = await outbox.resolve(email.id, 'resend');
  say(`outbox.resolve('${email.id}', 'resend') returned state "${answer.state}"`);
  await runWorker(pool, outbox);
  await status(pool);
}

async function status(pool: pg.Pool): Promise<void> {
  const email = await newest(pool);
  if (!email) return console.log('No test emails.');
  const attempts = await pool.query(
    'SELECT attempt, outcome, detail FROM nodemailer_outbox.attempts WHERE email_id = $1 ORDER BY attempt',
    [email.id],
  );
  const alerts = await pool.query('SELECT kind FROM nodemailer_outbox.alerts WHERE email_id = $1 ORDER BY created_at', [email.id]);
  const look = async () => (await checkSentFolder(imap, new Credentials(auth), [email])).get(email.id)!;
  let sent = await look();
  // The copy of an email that was just sent takes a few seconds to appear.
  for (let tries = 0; tries < 5 && email.state === 'sent' && 'copies' in sent && sent.copies.length === 0; tries++) {
    await sleep(2000);
    sent = await look();
  }

  console.log(`\nResult for "${email.subject}"`);
  console.log(`  Database:        ${describe(email)}`);
  for (const { attempt, outcome, detail } of attempts.rows) console.log(`  Attempt ${attempt}:       ${outcome ?? 'no result saved'}${detail ? `, ${detail}` : ''}`);
  console.log(`  Alerts:          ${alerts.rows.map((row) => row.kind).join(', ') || 'none'}`);
  console.log(`  Copies in Sent:  ${'error' in sent ? `could not check: ${sent.error}` : sent.copies.length}`);
  console.log(`  Copies received: look in the inbox and spam of ${to} for ${/test (\w+)/.exec(email.subject)?.[1]}`);
}

async function reset(pool: pg.Pool): Promise<void> {
  await pool.query('DROP SCHEMA nodemailer_outbox CASCADE');
  console.log('All test emails are forgotten. Nothing changed in Gmail.');
}

const commands: Record<string, (pool: pg.Pool) => Promise<void>> = { send, worker, resend, status, reset };
const command = commands[positionals[0] ?? ''];
if (!command || positionals.length > 1) fail(`Usage: ${SCRIPT} ${Object.keys(commands).join('|')} [--kill after-accepted|before-smtp]`);

const pool = await openDatabase();
try {
  await command(pool);
} catch (error) {
  if (!(error instanceof OutboxError)) throw error;
  console.error(`${error.code}: ${error.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
