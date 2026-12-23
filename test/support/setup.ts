import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createOutbox } from '../../src/index.ts';
import type { Outbox, OutboxEmail, OutboxEvents, OutboxOptions, SendInput } from '../../src/index.ts';
import { FAKE_AUTH, startFakeMailbox } from './fake-mailbox.ts';
import type { FakeMailbox, FakeMailboxOptions } from './fake-mailbox.ts';

const SERVER_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';

type Cleanup = (fn: () => Promise<void>) => void;

/** An empty database of its own for every test, so tests can run at the same time. */
export async function createTestDatabase(cleanup: Cleanup): Promise<{ pool: pg.Pool; url: string }> {
  const name = `outbox_test_${randomBytes(6).toString('hex')}`;
  await onServer(`CREATE DATABASE ${name}`);
  const url = new URL(SERVER_URL);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.href, max: 20 });
  pool.on('error', () => {});
  cleanup(async () => {
    await pool.end();
    await onServer(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  });
  return { pool, url: url.href };
}

async function onServer(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: SERVER_URL });
  await client.connect().catch((error: Error) => {
    throw new Error(`No test database: ${error.message}. Start it with "docker compose up -d --wait"`);
  });
  await client.query(sql);
  await client.end();
}

/** Everything is much faster than the defaults, in the same proportions. */
export const FAST = {
  pollMs: 20,
  sendTimeoutMs: 10_000,
  leaseMs: 12_000,
  retry: { maxAttempts: 4, baseDelayMs: 20, maxDelayMs: 100 },
  sentChecks: [40, 100, 200, 400],
} satisfies Partial<OutboxOptions>;

type EventName = Exclude<keyof OutboxEvents, 'error'>;
export const EVENT_NAMES = ['sent', 'unknown', 'failed', 'duplicate', 'paused'] as const satisfies readonly EventName[];

export interface TestSetup {
  mailbox: FakeMailbox;
  pool: pg.Pool;
  url: string;
  outbox: Outbox;
  /** Another worker on the same database and mailbox, as in a second process. */
  createWorker(overrides?: Partial<OutboxOptions>, eventNames?: readonly EventName[]): Outbox;
  events: { name: string; args: any[] }[];
  errors: Error[];
}

export async function setup(
  cleanup: Cleanup,
  mailboxOptions: FakeMailboxOptions = {},
  overrides: Partial<OutboxOptions> = {},
): Promise<TestSetup> {
  const [mailbox, { pool, url }] = await Promise.all([startFakeMailbox(mailboxOptions), createTestDatabase(cleanup)]);
  cleanup(() => mailbox.close());

  const events: TestSetup['events'] = [];
  const errors: Error[] = [];
  const createWorker = (more: Partial<OutboxOptions> = {}, eventNames: readonly EventName[] = EVENT_NAMES) => {
    const outbox = createOutbox({
      db: pool,
      transport: { host: '127.0.0.1', port: mailbox.smtpPort, secure: false, auth: FAKE_AUTH },
      imap: { host: '127.0.0.1', port: mailbox.imapPort, secure: false, auth: FAKE_AUTH },
      ...FAST,
      ...overrides,
      ...more,
    });
    for (const name of eventNames) {
      outbox.on(name, (...args: any[]) => void events.push({ name, args }));
    }
    outbox.on('error', (error) => void errors.push(error));
    cleanup(() => outbox.stop());
    return outbox;
  };
  const outbox = createWorker();
  await outbox.migrate();
  return { mailbox, pool, url, outbox, createWorker, events, errors };
}

let counter = 0;
export function anEmail(overrides: Partial<SendInput> = {}): SendInput {
  return {
    key: `private-key-${++counter}`,
    from: 'Owner <owner@example.test>',
    to: 'customer@example.test',
    subject: 'Your invoice',
    text: 'Hello',
    ...overrides,
  };
}

export async function waitFor<T>(check: () => Promise<T> | T, what = 'the expected result', ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Gave up waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function waitForState(outbox: Outbox, id: string, state: OutboxEmail['state'], extra = (_: OutboxEmail) => true) {
  return waitFor(async () => {
    const email = await outbox.get(id);
    return email?.state === state && extra(email) ? email : null;
  }, `state "${state}"`);
}

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function header(source: string, name: string): string | undefined {
  const head = source.slice(0, source.indexOf('\r\n\r\n')).replace(/\r\n[ \t]+/g, ' ');
  return new RegExp(`^${name}: *(.*)$`, 'im').exec(head)?.[1]?.trim();
}
