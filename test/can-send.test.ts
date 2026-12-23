/** The canSend option: the app says no, and nothing is claimed. Everything else goes on. */
import { describe, expect, it } from 'vitest';
import type { SmtpHook, SmtpStep } from './support/fake-smtp.ts';
import { anEmail, pause, setup, waitFor, waitForState } from './support/setup.ts';
import type { TestSetup } from './support/setup.ts';

const dropFirst = (step: SmtpStep): SmtpHook => (name, session) => (session.connection === 1 && name === step ? 'drop' : undefined);
const connections = (t: TestSetup) => t.mailbox.smtp.counts.connections;
const LONG = 400; // much longer than a poll or a retry

describe('an email is not claimed', () => {
  const no: [string, () => any][] = [
    ['returns false', () => false],
    ['returns a promise of false', async () => false],
    ['throws', () => { throw new Error('No idea'); }],
    ['rejects', async () => { throw new Error('No idea'); }],
    ['forgets to return', () => undefined],
    ['returns something that is not true', () => 'yes'],
  ];
  it.concurrent.for(no)('while canSend %s', async ([, answer], { onTestFinished }) => {
    let canSend: () => any = answer;
    const t = await setup(onTestFinished, {}, { canSend: () => canSend(), pollMs: 10 });
    const { id } = await t.outbox.send(anEmail());
    t.outbox.start();
    await pause(LONG);
    expect(await t.outbox.get(id)).toMatchObject({ state: 'queued', attempt: 0, error: null });
    expect(connections(t)).toBe(0);
    expect((await t.pool.query('SELECT 1 FROM nodemailer_outbox.attempts')).rows).toHaveLength(0);
    // An error is reported like any other. A plain "no" is not an error.
    expect(t.errors.some((e) => e.message.includes('No idea'))).toBe(answer.toString().includes('throw'));

    canSend = () => true;
    expect(await waitForState(t.outbox, id, 'sent')).toMatchObject({ attempt: 1 });
  });
});

it.concurrent('Sent checks, expired leases and events go on while it says no', async ({ onTestFinished }) => {
  let allowed = true;
  const t = await setup(onTestFinished, { onSmtp: (step, { connection }) => (step === (connection === 1 ? 'accepted' : 'message') ? 'drop' : undefined) }, { canSend: () => allowed, sentChecks: [150, 300] });
  const [found, lost] = [await t.outbox.send(anEmail()), await t.outbox.send(anEmail())];
  t.outbox.start();
  await waitForState(t.outbox, lost.id, 'unknown');
  allowed = false;
  const [crashed, waiting] = [await t.outbox.send(anEmail()), await t.outbox.send(anEmail())];
  await t.pool.query(`UPDATE nodemailer_outbox.emails SET state = 'sending', attempt = 1, lease_until = now(), due_at = NULL WHERE id = $1`, [crashed.id]);
  await t.pool.query(`INSERT INTO nodemailer_outbox.attempts (email_id, attempt) VALUES ($1, 1)`, [crashed.id]);

  const heard = (name: string, id: string) => waitFor(() => t.events.find((e) => e.name === name && e.args[0].id === id), `"${name}"`);
  expect((await heard('sent', found.id)).args[0]).toMatchObject({ confirmedBy: 'sent-folder' });
  await heard('unknown', lost.id);
  await heard('unknown', crashed.id);
  expect(await t.outbox.get(waiting.id)).toMatchObject({ state: 'queued', attempt: 0 });
  expect(connections(t)).toBe(2);
});

it.concurrent('holds back retries', async ({ onTestFinished }) => {
  let allowed = true;
  const onSmtp: SmtpHook = (step, { connection }) => {
    if (step !== 'rcpt' || connection > 2) return undefined;
    allowed = false;
    return connection === 1 ? '450 4.2.1 Try later' : '550 5.1.1 No such user';
  };
  const t = await setup(onTestFinished, { onSmtp }, { canSend: () => allowed });
  const { id } = await t.outbox.send(anEmail());
  t.outbox.start();
  await waitForState(t.outbox, id, 'queued', (e) => e.attempt === 1); // the automatic retry is due
  await pause(LONG);
  expect(await t.outbox.get(id)).toMatchObject({ state: 'queued', attempt: 1 });

  allowed = true;
  await waitForState(t.outbox, id, 'failed', (e) => e.retryAt === null);
  await t.outbox.retry(id);
  await pause(LONG);
  expect(await t.outbox.get(id)).toMatchObject({ state: 'queued', attempt: 2 });
  expect(connections(t)).toBe(2);

  allowed = true;
  await waitForState(t.outbox, id, 'sent');
});

it.concurrent('holds back a resend', async ({ onTestFinished }) => {
  let allowed = true;
  const t = await setup(onTestFinished, { onSmtp: dropFirst('message') }, { canSend: () => allowed });
  const { id } = await t.outbox.send(anEmail());
  t.outbox.start();
  await waitForState(t.outbox, id, 'unknown');
  allowed = false;
  await t.outbox.resolve(id, 'resend');
  await pause(LONG);
  expect(await t.outbox.get(id)).toMatchObject({ state: 'queued', attempt: 1 });
  expect(connections(t)).toBe(1);
  allowed = true;
  await waitForState(t.outbox, id, 'sent');
  expect(t.mailbox.accepted).toHaveLength(1);
});

it.concurrent('is asked before each email, and not when nothing is waiting', async ({ onTestFinished }) => {
  let left = 2;
  let asked = 0;
  const canSend = () => (asked++, left-- > 0);
  const t = await setup(onTestFinished, {}, { canSend });
  t.outbox.start();
  await pause(LONG);
  expect(asked).toBe(0);

  await Promise.all([1, 2, 3, 4].map(() => t.outbox.send(anEmail())));
  await waitFor(() => asked > 4);
  expect(t.mailbox.accepted).toHaveLength(2);
  const { rows } = await t.pool.query(`SELECT 1 FROM nodemailer_outbox.emails WHERE state = 'queued' AND attempt = 0`);
  expect(rows).toHaveLength(2);
});

it.concurrent('is not asked while sending is paused', async ({ onTestFinished }) => {
  let asked = 0;
  const t = await setup(onTestFinished, { onSmtp: (step) => (step === 'auth' ? '535 5.7.8 Username and Password not accepted' : undefined) }, { canSend: () => (asked++, true) });
  await t.outbox.send(anEmail());
  t.outbox.start();
  await waitFor(() => t.outbox.paused());
  await pause(LONG);
  expect(asked).toBe(1);
});

it.concurrent('claims nothing if stop() was called while it was thinking', async ({ onTestFinished }) => {
  const { promise: answer, resolve } = Promise.withResolvers<boolean>();
  let asked = false;
  const t = await setup(onTestFinished, {}, { canSend: () => ((asked = true), answer) });
  const { id } = await t.outbox.send(anEmail());
  t.outbox.start();
  await waitFor(() => asked);
  const stopped = t.outbox.stop();
  resolve(true);
  await stopped;
  expect(await t.outbox.get(id)).toMatchObject({ state: 'queued', attempt: 0 });
});

it.concurrent('does not use up the time for sending', async ({ onTestFinished }) => {
  const t = await setup(onTestFinished, {}, { sendTimeoutMs: 1500, leaseMs: 2500, canSend: async () => (await pause(2000), true) });
  const { id } = await t.outbox.send(anEmail());
  t.outbox.start();
  expect(await waitForState(t.outbox, id, 'sent')).toMatchObject({ attempt: 1, confirmedBy: 'smtp' });
});

it.concurrent('must be a function', async ({ onTestFinished }) => {
  const t = await setup(onTestFinished);
  expect(() => t.createWorker({ canSend: true as any })).toThrow('canSend must be a function');
});
