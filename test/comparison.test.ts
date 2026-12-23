/**
 * The same failures for the outbox and for plain Nodemailer with simple retries (a job table in
 * Postgres with row locks, 3 tries per run; see plainWorker in support/crash-child.mjs).
 * Counts the emails the server accepted. `npm run compare` prints the table for the README.
 */
import { afterAll, expect, it } from 'vitest';
import { releaseMailbox, startWorker } from './support/crash.ts';
import type { SmtpStep } from './support/fake-smtp.ts';
import { anEmail, setup, waitFor } from './support/setup.ts';

const EMAILS = 10;
const OPTIONS = {
  pollMs: 20,
  sendTimeoutMs: 10_000,
  leaseMs: 12_000,
  retry: { maxAttempts: 3, baseDelayMs: 20, maxDelayMs: 100 },
  sentChecks: [40, 100, 200],
};

interface Failure {
  drop?: SmtpStep;
  reply?: [SmtpStep, string];
  kill?: string;
}
type Counts = { once: number; twice: number; never: number };

const cases: [name: string, failure: Failure, plain: Counts, outbox: Counts][] = [
  ['Nothing goes wrong', {}, all('once'), all('once')],
  ['The server says "try again later" once', { reply: ['mail', '451 4.3.0 Try again later'] }, all('once'), all('once')],
  ['Connection drops before the email is sent', { drop: 'rcpt' }, all('once'), all('once')],
  ['Connection drops after the email is sent, but the server did not accept it', { drop: 'message' }, all('once'), all('never')],
  ['Connection drops after the server accepted it', { drop: 'accepted' }, all('twice'), all('once')],
  ['Process killed before the email is sent', { kill: 'smtp rcpt' }, all('once'), all('never')],
  ['Process killed after the server accepted it', { kill: 'smtp accepted' }, all('twice'), all('once')],
  ['Process killed after the reply, before saving it', { kill: 'save result: after statement 1' }, all('twice'), all('once')],
];

function all(outcome: keyof Counts): Counts {
  return { once: 0, twice: 0, never: 0, [outcome]: EMAILS };
}

const table: string[] = [];
afterAll(() => {
  const rows = table.sort().map((row) => row.slice(2));
  console.log(['| What goes wrong | Plain Nodemailer with retries | nodemailer-outbox |', '| --- | --- | --- |', ...rows].join('\n'));
});

it.concurrent.for(cases.map((c, index) => ({ index, name: c[0], failure: c[1], plain: c[2], outbox: c[3] })))(
  '$name',
  { timeout: 180_000 }, // the cases with killed processes are slow on a busy computer
  async ({ index, name, failure, plain, outbox }, { onTestFinished }) => {
    const [plainCounts, outboxCounts] = await Promise.all([count('plain', failure, onTestFinished), count('send', failure, onTestFinished)]);
    table.push(`${index} | ${name} | ${describe(plainCounts)} | ${describe(outboxCounts, true)} |`);
    expect(plainCounts).toEqual(plain);
    expect(outboxCounts).toEqual(outbox);
  },
);

/** Sends the emails one after another. Each one meets the failure, and then a healthy worker. */
async function count(task: 'plain' | 'send', failure: Failure, cleanup: Parameters<typeof setup>[0]): Promise<Counts> {
  const t = await setup(cleanup, {}, OPTIONS);
  await t.pool.query('CREATE TABLE jobs (id serial PRIMARY KEY, done boolean NOT NULL DEFAULT false, sent boolean NOT NULL DEFAULT false)');
  const start = () => startWorker({ url: t.url, mailbox: t.mailbox, task, options: OPTIONS, sharedMailbox: !failure.kill });
  let worker = start();
  cleanup(() => worker.kill());

  const counts: Counts = { once: 0, twice: 0, never: 0 };
  for (let i = 0; i < EMAILS; i++) {
    const before = t.mailbox.accepted.length;
    const killed = failure.kill && worker.killAt(failure.kill);
    if (!failure.kill) {
      let first: number | undefined;
      t.mailbox.smtp.setHook((step, session) => {
        first ??= session.connection;
        if (session.connection !== first) return undefined;
        if (step === failure.drop) return 'drop';
        return step === failure.reply?.[0] ? failure.reply[1] : undefined;
      });
    }

    const id = task === 'send' ? (await t.outbox.send(anEmail())).id : (await t.pool.query('INSERT INTO jobs DEFAULT VALUES RETURNING id')).rows[0].id;
    if (killed) {
      await killed;
      // The process is dead for certain, so there is no need to wait for its lease to run out.
      await t.pool.query(`UPDATE nodemailer_outbox.emails SET lease_until = now() WHERE state = 'sending'`);
      releaseMailbox(t.mailbox);
      worker = start();
    }
    const settled =
      task === 'plain'
        ? 'SELECT 1 FROM jobs WHERE id = $1 AND done'
        : `SELECT 1 FROM nodemailer_outbox.emails WHERE id = $1 AND (state = 'sent' OR (state = 'unknown' AND next_check_at IS NULL))`;
    await waitFor(async () => (await t.pool.query(settled, [id])).rows[0], `the ${task} worker to finish`, 15_000);

    const accepted = t.mailbox.accepted.length - before;
    if (accepted > 2) throw new Error(`${accepted} copies`);
    if (task === 'send') expect((await t.outbox.get(id))!.state).toBe(accepted === 1 ? 'sent' : 'unknown');
    counts[accepted === 0 ? 'never' : accepted === 1 ? 'once' : 'twice']++;
  }
  return counts;
}

function describe({ once, twice, never }: Counts, outbox = false): string {
  const parts = [once && `${once} sent once`, twice && `**${twice} sent twice**`, never && `${never} ${outbox ? 'not sent, owner told' : 'not sent'}`];
  return parts.filter(Boolean).join(', ');
}
