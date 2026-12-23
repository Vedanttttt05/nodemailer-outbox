/** Runs against the built library in dist/, and the real Prisma 8. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import postgres from '@prisma/orm-postgres/runtime';
import { contractFromJson } from '@prisma/orm-postgres/static';
import pg from 'pg';
import { createOutbox, fromPrisma8 } from '../../dist/index.js';
import type { Contract } from './contract.d.ts';
import contractJson from './contract.json' with { type: 'json' };

const server = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
const name = `outbox_prisma8_${randomBytes(6).toString('hex')}`;
const url = Object.assign(new URL(server), { pathname: `/${name}` }).href;

const admin = new pg.Pool({ connectionString: server, max: 1 });
const pool = new pg.Pool({ connectionString: url });
const db = postgres({ contract: contractFromJson<Contract>(contractJson), pg: pool });
const nowhere = { host: '127.0.0.1', port: 1, secure: false, auth: { user: 'u', pass: 'p' } };
const outbox = createOutbox({ db: pool, transport: nowhere, imap: nowhere });
const prisma = (...args: string[]) =>
  execFileSync(process.execPath, ['node_modules/prisma/' + prismaBin(), ...args], {
    cwd: import.meta.dirname,
    env: { ...process.env, DATABASE_URL: url, DO_NOT_TRACK: '1', CI: '1' },
    stdio: 'pipe',
  }).toString();
const countOrders = async () => (await pool.query('SELECT count(*)::int AS n FROM "Order"')).rows[0].n;

function prismaBin(): string {
  const bin = JSON.parse(execFileSync(process.execPath, ['-p', "JSON.stringify(require('./node_modules/prisma/package.json').bin)"], { cwd: import.meta.dirname }).toString());
  return typeof bin === 'string' ? bin : bin.prisma;
}

before(async () => {
  await admin.query(`CREATE DATABASE ${name}`);
  prisma('db', 'init');
  await outbox.migrate();
});

after(async () => {
  await db.close();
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
  const saved = await db.transaction(async (tx) => {
    await tx.orm.public.Order.create({ total: 42 });
    return outbox.send(email('together'), { tx: fromPrisma8(tx) });
  });
  assert.equal(await countOrders(), 1);
  const found = await outbox.get(saved.id);
  assert.equal(found?.state, 'queued');
  assert.equal(found?.subject, email('').subject);
  assert.deepEqual(saved, found);
});

test('saves neither when the transaction fails', async () => {
  let id = '';
  const failing = db.transaction(async (tx) => {
    await tx.orm.public.Order.create({ total: 7 });
    id = (await outbox.send(email('undone'), { tx: fromPrisma8(tx) })).id;
    throw new Error('payment failed');
  });
  await assert.rejects(failing, /payment failed/);
  assert.equal(await countOrders(), 1);
  assert.equal(await outbox.get(id), null);
});

test('a repeated key works inside a transaction', async () => {
  const send = (overrides = {}) =>
    db.transaction((tx) => outbox.send({ ...email('repeated'), ...overrides }, { tx: fromPrisma8(tx) }));
  const first = await send();
  assert.equal((await send()).id, first.id);
  await assert.rejects(send({ subject: 'Other' }), { code: 'KEY_CONFLICT' });
});

test('"prisma db update" leaves the outbox tables alone', async () => {
  const { id } = await outbox.send(email('kept'));
  prisma('db', 'update');
  assert.equal((await outbox.get(id))?.state, 'queued');
});
