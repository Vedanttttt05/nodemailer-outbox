/** The "sent" event: when it fires, and that it costs nothing in apps that don't use it. */
import { expect, it } from 'vitest';
import type { SmtpHook, SmtpStep } from './support/fake-smtp.ts';
import { anEmail, EVENT_NAMES, pause, setup, waitFor, waitForState } from './support/setup.ts';
import type { TestSetup } from './support/setup.ts';

const dropFirst = (step: SmtpStep): SmtpHook => (name, session) => (session.connection === 1 && name === step ? 'drop' : undefined);
const HIDDEN = 60_000; // the Sent copy shows up long after the test
const NOT_SENT = EVENT_NAMES.filter((name) => name !== 'sent');

const sentEvents = (t: TestSetup) => t.events.filter((e) => e.name === 'sent');
const savedEvents = async (t: TestSetup) => (await t.pool.query(`SELECT * FROM nodemailer_outbox.alerts WHERE kind = 'sent'`)).rows;
const skipWaits = (t: TestSetup) => t.pool.query(`UPDATE nodemailer_outbox.alerts SET due_at = now() WHERE handled_at IS NULL`);

it.concurrent('fires once when the server accepted the email', async ({ onTestFinished }) => {
  const t = await setup(onTestFinished);
  const { id } = await t.outbox.send(anEmail());
  t.outbox.start();
  const event = await waitFor(() => sentEvents(t)[0]);
  expect(event.args).toEqual([expect.objectContaining({ id, state: 'sent', confirmedBy: 'smtp', sentAt: expect.any(Date) })]);
  await waitFor(async () => (await savedEvents(t))[0].handled_at);
  await skipWaits(t);
  await pause(200);
  expect(sentEvents(t)).toHaveLength(1);
});

it.concurrent('is repeated until the handler succeeds, also after a restart', async ({ onTestFinished }) => {
  const t = await setup(onTestFinished);
  let calls = 0;
  const worker = () => {
    const outbox = t.createWorker({}, NOT_SENT);
    outbox.on('sent', async () => {
      if (++calls <= 2) throw new Error('The shop database is down');
    });
    outbox.start();
    return outbox;
  };
  const first = worker();
  await t.outbox.send(anEmail());
  await waitFor(() => calls === 1);
  await first.stop();
  worker();
  for (const call of [2, 3]) {
    // Not ===, because on a slow machine the next call can come before this one is noticed.
    await waitFor(async () => (await skipWaits(t), calls >= call));
  }
  await waitFor(async () => (await savedEvents(t))[0].handled_at);
  await pause(200);
  expect(calls).toBe(3);
  expect(t.mailbox.accepted).toHaveLength(1);
});

it.concurrent('fires when an unclear email is found in Sent', async ({ onTestFinished }) => {
  const t = await setup(onTestFinished, { onSmtp: dropFirst('accepted') });
  const { id } = await t.outbox.send(anEmail());
  t.outbox.start();
  const event = await waitFor(() => sentEvents(t)[0]);
  expect(event.args[0]).toMatchObject({ id, confirmedBy: 'sent-folder' });
});

it.concurrent('fires when the owner answers "sent", in a process without a handler', async ({ onTestFinished }) => {
  const t = await setup(onTestFinished, { onSmtp: dropFirst('accepted'), sentDelayMs: HIDDEN });
  const { id } = await t.outbox.send(anEmail());
  t.outbox.start();
  await waitForState(t.outbox, id, 'unknown');
  expect(sentEvents(t)).toHaveLength(0);
  await t.createWorker({}, []).resolve(id, 'sent');
  const event = await waitFor(() => sentEvents(t)[0]);
  expect(event.args[0]).toMatchObject({ id, confirmedBy: 'owner' });
  await pause(200);
  expect(sentEvents(t)).toHaveLength(1);
});

it.concurrent('is not saved when no worker has a handler', async ({ onTestFinished }) => {
  const t = await setup(onTestFinished, { onSmtp: dropFirst('accepted'), sentDelayMs: HIDDEN });
  const worker = t.createWorker({}, NOT_SENT);
  const ids = (await Promise.all([1, 2, 3].map(() => worker.send(anEmail())))).map((e) => e.id);
  worker.start();
  const unclear = await waitFor(async () => (await Promise.all(ids.map((id) => worker.get(id)))).find((e) => e!.state === 'unknown'));
  await worker.resolve(unclear.id, 'sent');
  for (const id of ids) await waitForState(worker, id, 'sent');
  expect(await savedEvents(t)).toHaveLength(0);

  // A handler that is added later doesn't hear about old emails.
  t.outbox.start();
  await pause(200);
  expect(sentEvents(t)).toHaveLength(0);
});

it.concurrent('is saved while the only worker with a handler is down, but not forever', async ({ onTestFinished }) => {
  const t = await setup(onTestFinished);
  const seen = async () => (await t.pool.query('SELECT sent_handler_seen_at FROM nodemailer_outbox.control')).rows[0].sent_handler_seen_at;
  t.outbox.start();
  await waitFor(seen, 'the worker with the handler to be noticed');
  await t.outbox.stop();

  const other = t.createWorker({}, NOT_SENT);
  other.start();
  const { id } = await other.send(anEmail());
  await waitForState(other, id, 'sent');
  expect(await savedEvents(t)).toHaveLength(1);
  expect(sentEvents(t)).toHaveLength(0);

  // After a week without it, the app doesn't seem to use the event any more.
  await t.pool.query(`UPDATE nodemailer_outbox.control SET sent_handler_seen_at = now() - interval '8 days'`);
  const later = await other.send(anEmail());
  await waitForState(other, later.id, 'sent');
  expect(await savedEvents(t)).toHaveLength(1);

  const back = t.createWorker();
  back.start();
  expect((await waitFor(() => sentEvents(t)[0])).args[0].id).toBe(id);
  await waitFor(async () => (await seen()) > new Date(Date.now() - 3_600_000), 'the worker to be noticed again');
});

it.concurrent('does not hold up more important events when its handler is slow', async ({ onTestFinished }) => {
  const t = await setup(onTestFinished, { onSmtp: (step, { connection }) => (step === 'rcpt' && connection === 2 ? '550 5.1.1 No such user' : undefined) });
  const worker = t.createWorker({}, NOT_SENT);
  const { promise: slow, resolve: goOn } = Promise.withResolvers<void>();
  onTestFinished(async () => goOn());
  let calls = 0;
  worker.on('sent', () => (calls++, slow));
  await worker.send(anEmail());
  worker.start();
  await waitFor(() => calls === 1);
  await worker.send(anEmail());
  await waitFor(() => t.events.find((e) => e.name === 'failed'), 'the "failed" event');
  goOn();
});
