/** cancel(): only for emails that certainly did not go out, also when a worker wants the same one. */
import { describe, expect, it } from 'vitest';
import type { Database } from '../src/index.ts';
import type { SmtpHook, SmtpStep } from './support/fake-smtp.ts';
import { anEmail, header, pause, setup, waitFor, waitForState } from './support/setup.ts';
import type { TestSetup } from './support/setup.ts';

const at = (connection: number, step: SmtpStep, action: string): SmtpHook => (name, session) => (session.connection === connection && name === step ? action : undefined);
const LONG = 300; // longer than all retry delays
const connections = (t: TestSetup) => t.mailbox.smtp.counts.connections;

/** Nothing more happens to it: no send, no Sent check, no event. */
async function staysCancelled(t: TestSetup, id: string, attempt: number) {
  const before = connections(t);
  t.outbox.start();
  await pause(LONG);
  expect(await t.outbox.get(id)).toMatchObject({ state: 'cancelled', attempt, retryAt: null });
  expect(connections(t)).toBe(before);
}

describe('cancels', () => {
  it.concurrent('a queued email', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished);
    const { id } = await t.outbox.send(anEmail());
    expect(await t.outbox.cancel(id)).toMatchObject({ id, state: 'cancelled', attempt: 0, error: null });
    await staysCancelled(t, id, 0);
    expect(t.events).toHaveLength(0);
  });

  it.concurrent('a failed email that would be retried', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: at(1, 'rcpt', '450 4.2.1 Try later') }, { retry: { baseDelayMs: 200 } });
    const { id } = await t.outbox.send(anEmail());
    t.outbox.start();
    await waitForState(t.outbox, id, 'failed');
    expect(await t.outbox.cancel(id)).toMatchObject({ state: 'cancelled', error: expect.stringContaining('Try later') });
    await staysCancelled(t, id, 1);
  });

  it.concurrent('an email that failed for good, and its event', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: at(1, 'rcpt', '550 5.1.1 No such user') });
    const worker = t.createWorker({}, []); // has no handlers, so the event waits
    const { id } = await worker.send(anEmail());
    worker.start();
    await waitForState(worker, id, 'failed');
    await worker.stop();
    await worker.cancel(id);
    await staysCancelled(t, id, 1);
    expect(t.events).toHaveLength(0);
  });

  it.concurrent('an email that is queued again after an account problem', async ({ onTestFinished }) => {
    // The attempt was certainly refused, so nothing went out.
    const t = await setup(onTestFinished, { onSmtp: at(1, 'auth', '535 5.7.8 Username and Password not accepted') });
    const { id } = await t.outbox.send(anEmail());
    t.outbox.start();
    await waitFor(() => t.outbox.paused());
    await t.outbox.cancel(id);
    await t.outbox.resume();
    await staysCancelled(t, id, 1);
  });

  it.concurrent('for good: nothing brings the email back, and its key stays taken', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished);
    const input = anEmail();
    const { id } = await t.outbox.send(input);
    await t.outbox.cancel(id);
    const actions = [() => t.outbox.cancel(id), () => t.outbox.retry(id), () => t.outbox.resolve(id, 'resend'), () => t.outbox.resolve(id, 'sent')];
    for (const action of actions) {
      await expect(action()).rejects.toMatchObject({ code: 'WRONG_STATE', message: expect.stringContaining('"cancelled"') });
    }
    expect(await t.outbox.send(input)).toMatchObject({ id, state: 'cancelled' });
    await staysCancelled(t, id, 0);
  });
});

describe('refuses', () => {
  it.concurrent('an email that is being sent, and one that was sent', async ({ onTestFinished }) => {
    const { promise: held, resolve: goOn } = Promise.withResolvers<void>();
    const t = await setup(onTestFinished, { onSmtp: (step) => (step === 'message' ? held : undefined) });
    const { id } = await t.outbox.send(anEmail());
    t.outbox.start();
    await waitForState(t.outbox, id, 'sending');
    await expect(t.outbox.cancel(id)).rejects.toMatchObject({ code: 'WRONG_STATE', message: expect.stringContaining('"sending"') });
    goOn();
    await waitForState(t.outbox, id, 'sent');
    await expect(t.outbox.cancel(id)).rejects.toMatchObject({ code: 'WRONG_STATE', message: expect.stringContaining('"sent"') });
    expect((await t.outbox.get(id))!.state).toBe('sent');
  });

  it.concurrent('an unknown email, and its resend', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: at(1, 'message', 'drop') });
    const { id } = await t.outbox.send(anEmail());
    t.outbox.start();
    await waitForState(t.outbox, id, 'unknown');
    await expect(t.outbox.cancel(id)).rejects.toMatchObject({ code: 'WRONG_STATE', message: expect.stringContaining('"unknown"') });

    await t.outbox.stop();
    await t.outbox.resolve(id, 'resend');
    await expect(t.outbox.cancel(id)).rejects.toMatchObject({ code: 'MAY_HAVE_BEEN_SENT' });
    expect(await t.outbox.get(id)).toMatchObject({ state: 'queued' });
    t.outbox.start();
    await waitForState(t.outbox, id, 'sent');
    expect(t.mailbox.accepted).toHaveLength(1);
  });

  it.concurrent('a resend whose first worker never reported back', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished);
    const { id } = await t.outbox.send(anEmail());
    await t.pool.query(`UPDATE nodemailer_outbox.emails SET attempt = 2`);
    await t.pool.query(`INSERT INTO nodemailer_outbox.attempts (email_id, attempt, outcome) VALUES ($1, 1, NULL), ($1, 2, 'not-accepted')`, [id]);
    await expect(t.outbox.cancel(id)).rejects.toMatchObject({ code: 'MAY_HAVE_BEEN_SENT' });
  });

  it.concurrent('an id that does not exist', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished);
    await expect(t.outbox.cancel('00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('at the same moment as a worker', () => {
  /** A database that stops right before the COMMIT of the transaction that runs a statement with `text`. */
  function stopBeforeCommit(pool: TestSetup['pool'], text: string) {
    const reached = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    const db: Database = {
      query: (sql, params) => pool.query(sql, params),
      async connect() {
        const client = await pool.connect();
        let matched = false;
        return {
          on: (event, listener) => client.on(event, listener),
          removeListener: (event, listener) => client.removeListener(event, listener),
          release: (destroy) => client.release(destroy),
          async query(sql, params) {
            if (matched && sql === 'COMMIT') {
              reached.resolve();
              await goOn.promise;
            }
            const result = await client.query(sql, params);
            matched ||= sql.includes(text) && result.rows.length > 0;
            return result;
          },
        };
      },
    };
    return { db, reached: reached.promise, goOn: goOn.resolve };
  }

  it.concurrent('the claim was first: cancel waits for it, and refuses', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished);
    const { db, reached, goOn } = stopBeforeCommit(t.pool, "SET state = 'sending'");
    onTestFinished(async () => goOn());
    const { id } = await t.outbox.send(anEmail());
    t.createWorker({ db }).start();
    await reached;
    let answer: unknown = 'none yet';
    const cancelled = t.outbox.cancel(id).then((email) => (answer = email), (error) => (answer = error));
    await pause(LONG);
    expect(answer).toBe('none yet');
    goOn();
    await cancelled;
    expect(answer).toMatchObject({ code: 'WRONG_STATE' });
    await waitForState(t.outbox, id, 'sent');
    expect(t.mailbox.accepted).toHaveLength(1);
  });

  it.concurrent('cancel was first: the worker skips the email', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished);
    const { db, reached, goOn } = stopBeforeCommit(t.pool, "SET state = 'cancelled'");
    onTestFinished(async () => goOn());
    const [first, second] = [await t.outbox.send(anEmail()), await t.outbox.send(anEmail())];
    const cancelled = t.createWorker({ db }).cancel(first.id);
    await reached;
    t.outbox.start();
    await waitForState(t.outbox, second.id, 'sent'); // it isn't held up either
    goOn();
    expect(await cancelled).toMatchObject({ state: 'cancelled' });
    await pause(LONG);
    expect(await t.outbox.get(first.id)).toMatchObject({ state: 'cancelled', attempt: 0 });
    expect(t.mailbox.accepted).toHaveLength(1);
  });

  it.concurrent('many times: every email is either cancelled or sent, never both', async ({ onTestFinished }) => {
    const t = await setup(onTestFinished, { onSmtp: (step) => (step === 'mail' && Math.random() < 0.3 ? '451 4.3.0 Try later' : undefined) }, { concurrency: 4, pollMs: 5, retry: { maxAttempts: 50, baseDelayMs: 1, maxDelayMs: 5 } });
    const ids = (await Promise.all(Array.from({ length: 120 }, () => t.outbox.send(anEmail())))).map((e) => e.id);
    for (const worker of [t.outbox, t.createWorker(), t.createWorker()]) worker.start();
    const answers = await Promise.all(
      ids.map(async (id) => {
        await pause(Math.random() * 1500);
        return t.outbox.cancel(id).then(() => 'cancelled', (error) => error.code);
      }),
    );
    await waitFor(async () => (await t.pool.query(`SELECT 1 FROM nodemailer_outbox.emails WHERE state NOT IN ('sent', 'cancelled')`)).rows.length === 0, 'all emails to be settled');
    await pause(LONG);
    const accepted = t.mailbox.accepted.map((source) => header(source, 'X-Outbox-Id'));
    for (const [i, id] of ids.entries()) {
      const state = answers[i] === 'cancelled' ? 'cancelled' : 'sent';
      expect([answers[i], (await t.outbox.get(id))!.state, accepted.filter((a) => a === id).length]).toEqual([
        state === 'cancelled' ? 'cancelled' : 'WRONG_STATE', state, state === 'sent' ? 1 : 0,
      ]);
    }
    const count = answers.filter((a) => a === 'cancelled').length;
    expect(count).toBeGreaterThan(5); // both sides did win sometimes
    expect(count).toBeLessThan(115);
  });
});
