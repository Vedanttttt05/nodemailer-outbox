/** Runs against the built library in dist/, and the real Prisma 7. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { createOutbox, fromPrisma7 } from '../../dist/index.js';
import { PrismaClient } from './generated/client.ts';

const server = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const name = `outbox_prisma7_${randomBytes(6).toString('hex')}`;
const url = Object.assign(new URL(server), { pathname: `/${name}` }).href;

const admin = new pg.Pool({ connectionString: server, max: 1 });
let pool: pg.Pool;
let prisma: PrismaClient;
let outbox: ReturnType<typeof createOutbox>;
const pushSchema = () =>
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'db', 'push'], {
    cwd: import.meta.dirname,
    env: { ...process.env, DATABASE_URL: url, CHECKPOINT_DISABLE: '1' }, // no update check
    stdio: 'pipe',
  }).toString();

before(async () => {
  await admin.query(`CREATE DATABASE ${name}`);
  pool = new pg.Pool({ connectionString: url });
  prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  const nowhere = { host: '127.0.0.1', port: 1, secure: false, auth: { user: 'u', pass: 'p' } };
  outbox = createOutbox({ db: pool, transport: nowhere, imap: nowhere });
  await outbox.migrate();
  pushSchema();
});

after(async () => {
  await prisma.$disconnect();
  await pool.end();
  await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
  await admin.end();
});

const email = (key: string) => ({
  key,
  from: 'Shop <shop@example.test>',
  to: 'customer@example.test',
  subject: 'Bestellung für "Zoë" $1 \\ 100%',
  text: "It's $2 off\nsecond line",
  references: ['<a@example.test>'],
});

test('saves the order and the email together', async () => {
  const saved = await prisma.$transaction(async (tx) => {
    await tx.order.create({ data: { total: 42 } });
    return outbox.send(email('together'), { tx: fromPrisma7(tx) });
  });
  assert.equal(await prisma.order.count(), 1);
  const found = await outbox.get(saved.id);
  assert.equal(found?.state, 'queued');
  assert.equal(found?.subject, email('').subject);
  assert.ok(found?.createdAt instanceof Date && Math.abs(Date.now() - found.createdAt.getTime()) < 60_000);
  assert.deepEqual(saved, found);
});

test('saves neither when the transaction fails', async () => {
  let id = '';
  const failing = prisma.$transaction(async (tx) => {
    await tx.order.create({ data: { total: 7 } });
    id = (await outbox.send(email('undone'), { tx: fromPrisma7(tx) })).id;
    throw new Error('payment failed');
  });
  await assert.rejects(failing, /payment failed/);
  assert.equal(await prisma.order.count({ where: { total: 7 } }), 0);
  assert.equal(await outbox.get(id), null);
});

test('a repeated key works inside a transaction', async () => {
  const send = (overrides = {}) =>
    prisma.$transaction((tx) => outbox.send({ ...email('repeated'), ...overrides }, { tx: fromPrisma7(tx) }));
  const first = await send();
  assert.equal((await send()).id, first.id);
  await assert.rejects(send({ subject: 'Other' }), { code: 'KEY_CONFLICT' });
});

test('"prisma db push" leaves the outbox tables alone', async () => {
  const { id } = await outbox.send(email('kept'));
  const output = pushSchema();
  assert.doesNotMatch(output, /nodemailer_outbox|data loss/i);
  assert.equal((await outbox.get(id))?.state, 'queued');
});
