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
  /** Brings the database and the mailbox to the point where the worker starts. */
  prepare(t: TestSetup): Promise<string>;
  /** True once the worker has nothing left to do. */
  done(t: TestSetup, id: string): Promise<boolean>;
}

const scenarios = {
  'sending an email': {
    task: 'send',
    prepare: async (t) => (await t.outbox.send(anEmail())).id,
    done: async (t, id) => (await t.outbox.get(id))!.state === 'sent',
  },
  'finding an unclear email in Sent': {
    task: 'send',
    prepare: (t) => crashedAttempt(t, 'accepted'),
    done: async (t, id) => (await t.outbox.get(id))!.state === 'sent',
  },
  'telling the owner about an email that is not in Sent': {
    task: 'send',
    prepare: (t) => crashedAttempt(t, 'message'),
    done: async (t) => (await t.pool.query('SELECT 1 FROM nodemailer_outbox.alerts WHERE handled_at IS NOT NULL')).rows.length > 0,
  },
  'resending because the owner said so': {
    task: 'resend',
    async prepare(t) {
      const id = await crashedAttempt(t, 'message');
      // The first attempt is over for certain.
      await t.pool.query(`UPDATE nodemailer_outbox.emails SET state = 'unknown', unknown_since = now(), checks_started_at = now(),
         next_check_at = now() + interval '1 hour', lease_until = now() - interval '1 minute'`);
      return id;
    },
    done: async (t, id) => (await t.outbox.get(id))!.state === 'sent',
  },
} satisfies Record<string, Scenario>;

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
  else await waitFor(() => scenario.done(t, id), 'a clean run');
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
    it('covers the whole path', () => {
      expect(steps.length).toBeGreaterThan(scenario.task === 'resend' ? 20 : 8);
      expect(steps.some((s) => s.endsWith('after commit') || s.endsWith(': after'))).toBe(true);
    });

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
        if (current.state === 'sent') return current;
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
      expect(email.state).toBe(accepted === 1 ? 'sent' : 'unknown');
    });
  });
}
