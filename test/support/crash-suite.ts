/**
 * Kills a real worker process at every step it goes through, then lets another worker clean up.
 * The steps are not written down here: a clean run finds them, so new code is covered by itself.
 */
import { describe, expect, it } from 'vitest';
import { releaseMailbox, startWorker } from './crash.ts';
import type { Task } from './crash.ts';
import { anEmail, setup, waitFor } from './setup.ts';
import type { TestSetup } from './setup.ts';

// The time limits are long, so that a busy computer doesn't change what happens.
const OPTIONS = { pollMs: 20, sendTimeoutMs: 10_000, leaseMs: 12_000, sentChecks: [40, 150, 400] };
type Cleanup = Parameters<typeof setup>[0];

interface Scenario {
  task: Task;
  /** A clean run must go through at least these steps. Otherwise the test has lost its aim. */
  covers: string[];
  /** Brings the database and the mailbox to the point where the worker starts. */
  prepare(t: TestSetup): Promise<string>;
  /** True once the worker has nothing left to do. */
  done(t: TestSetup, id: string): Promise<boolean>;
}

const scenarios = {
  'sending an email': {
    task: 'send',
    covers: ['note the "sent" handler: before', 'canSend', 'claim: before commit', 'smtp accepted', 'save result: after commit', 'sent handler', 'alert handled: after'],
    prepare: async (t) => (await t.outbox.send(anEmail())).id,
    done: (t) => eventHandled(t, 'sent'),
  },
  'finding an unclear email in Sent': {
    task: 'send',
    covers: ['lease expired: before commit', 'imap UID SEARCH', 'save Sent check: before commit', 'sent handler', 'alert handled: after'],
    prepare: (t) => crashedAttempt(t, 'accepted'),
    done: (t) => eventHandled(t, 'sent'),
  },
  'telling the owner about an email that is not in Sent': {
    task: 'send',
    covers: ['lease expired: before commit', 'imap UID SEARCH', 'save Sent check: before commit', 'unknown handler', 'alert handled: after'],
    prepare: (t) => crashedAttempt(t, 'message'),
    done: (t) => eventHandled(t, 'unknown'),
  },
  'resending because the owner said so': {
    task: 'resend',
    covers: ['imap UID SEARCH', 'resend: before commit', 'canSend', 'claim: before commit', 'smtp accepted', 'sent handler', 'alert handled: after'],
    prepare: (t) => unknownEmail(t, 'message'),
    done: (t) => eventHandled(t, 'sent'),
  },
  'closing an email because the owner said that it arrived': {
    task: 'close',
    covers: ['answer "sent": before commit', 'answer "sent": after commit', 'sent handler', 'alert handled: after'],
    prepare: (t) => unknownEmail(t, 'accepted'),
    done: (t) => eventHandled(t, 'sent'),
  },
  'cancelling an email': {
    task: 'cancel',
    covers: ['cancel: after statement 1', 'cancel: before commit', 'cancel: after commit'],
    prepare: async (t) => (await t.outbox.send(anEmail())).id,
    // Until the worker has started after it, and left the email alone.
    done: async (t, id) => (await t.outbox.get(id))!.state === 'cancelled' && (await workerWasSeen(t)),
  },
} satisfies Record<string, Scenario>;

async function eventHandled(t: TestSetup, kind: string): Promise<boolean> {
  return (await t.pool.query('SELECT 1 FROM nodemailer_outbox.alerts WHERE kind = $1 AND handled_at IS NOT NULL', [kind])).rows.length > 0;
}
async function workerWasSeen(t: TestSetup): Promise<boolean> {
  return (await t.pool.query('SELECT 1 FROM nodemailer_outbox.control WHERE sent_handler_seen_at IS NOT NULL')).rows.length > 0;
}

/** An email whose unclear first attempt is over for certain, and that is not checked for a while. */
async function unknownEmail(t: TestSetup, step: string): Promise<string> {
  const id = await crashedAttempt(t, step);
  await t.pool.query(`UPDATE nodemailer_outbox.emails SET state = 'unknown', unknown_since = now(), checks_started_at = now(),
     next_check_at = now() + interval '1 hour', lease_until = now() - interval '1 minute'`);
  return id;
}

/** Leaves the email as a worker does that died in the middle of its first attempt. */
async function crashedAttempt(t: TestSetup, step: string): Promise<string> {
  const { id } = await t.outbox.send(anEmail());
  const worker = startWorker({ url: t.url, mailbox: t.mailbox, task: 'send', options: OPTIONS, killAt: `smtp ${step}` });
  await worker.killed;
  await t.pool.query(`UPDATE nodemailer_outbox.emails SET lease_until = now()`);
  return id;
}

async function run(scenario: Scenario, cleanup: Cleanup, killAt?: string) {
  const t = await setup(cleanup, {}, OPTIONS);
  const id = await scenario.prepare(t);
  const before = t.mailbox.accepted.length;
  const worker = startWorker({ url: t.url, mailbox: t.mailbox, task: scenario.task, emailId: id, options: OPTIONS, killAt });
  cleanup(() => worker.kill());
  if (killAt) await worker.killed;
  else {
    const missing = () => scenario.covers.filter((step) => !worker.steps.includes(step));
    await waitFor(async () => (await scenario.done(t, id)) && missing().length === 0, 'a clean run', 20_000).catch((error: Error) => {
      throw new Error(`${error.message}. Missing steps: ${missing().join(', ') || 'none'}`);
    });
  }
  return { t, id, before, worker };
}

/** One test file per scenario, so that they run at the same time. */
export async function killAtEveryStep(name: keyof typeof scenarios): Promise<void> {
  const scenario: Scenario = scenarios[name];
  // Cleanups of the clean run happen right away, because this is not inside a test.
  const cleanups: (() => Promise<void>)[] = [];
  const { worker } = await run(scenario, (fn) => cleanups.push(fn));
  const steps = [...worker.steps];
  for (const cleanup of cleanups.reverse()) await cleanup();

  describe(`killed while ${name}`, () => {
    it.concurrent.for(steps)('at "%s"', async (killAt, { onTestFinished }) => {
      const { t, id, before } = await run(scenario, onTestFinished, killAt);
      releaseMailbox(t.mailbox);
      t.outbox.start();

      // What a dead worker had taken comes back after a while. It is dead for certain, so skip those waits.
      await t.pool.query(`UPDATE nodemailer_outbox.emails SET lease_until = now() WHERE state = 'sending'`);
      await t.pool.query(`UPDATE nodemailer_outbox.emails SET next_check_at = now() WHERE next_check_at > now()`);
      await t.pool.query(`UPDATE nodemailer_outbox.alerts SET due_at = now() WHERE handled_at IS NULL`);

      const email = await waitFor(async () => {
        const current = (await t.outbox.get(id))!;
        if (current.state === 'cancelled') return current;
        // "sent" is final too, once the app has heard about it, from either worker.
        if (current.state === 'sent') return (await eventHandled(t, 'sent')) ? current : null;
        // Unknown is final once all checks are done and the owner has heard about it, from either worker.
        const { rows } = await t.pool.query(
          `SELECT 1 FROM nodemailer_outbox.emails JOIN nodemailer_outbox.alerts ON email_id = emails.id
           WHERE state = 'unknown' AND next_check_at IS NULL AND kind = 'unknown' AND handled_at IS NOT NULL`,
        );
        return rows.length > 0 ? current : null;
      }, 'the email to be settled');

      // The server's count is the truth. Never a second copy, and the database says what happened.
      const accepted = t.mailbox.accepted.length;
      expect(accepted).toBeLessThanOrEqual(1);
      expect(accepted).toBeGreaterThanOrEqual(before);
      if (scenario.task === 'cancel') {
        // Whoever called cancel() may never have heard the answer. The database has one, and it is the truth.
        expect(email.state).toBe(killAt.startsWith('cancel') && killAt !== 'cancel: after commit' ? 'sent' : 'cancelled');
        expect(accepted).toBe(email.state === 'sent' ? 1 : 0);
      } else expect(email.state).toBe(accepted === 1 ? 'sent' : 'unknown');
      // Exactly one "sent" event for an email that was sent, and none for others.
      const { rows } = await t.pool.query(`SELECT 1 FROM nodemailer_outbox.alerts WHERE kind = 'sent'`);
      expect(rows).toHaveLength(email.state === 'sent' ? 1 : 0);
    });
  });
}
