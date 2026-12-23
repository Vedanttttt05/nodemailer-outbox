/**
 * A tiny shop. An order and its confirmation email are saved in one transaction.
 *
 *   docker compose up -d --wait     a throwaway Postgres
 *   cp .env.example .env            then fill it in
 *   npm run example                 this SENDS REAL EMAIL through the account in .env
 *
 *   curl -X POST localhost:3000/orders -d '{"email":"you@example.com","item":"Tea"}'
 *   curl localhost:3000/emails/<id>
 *   curl -X POST localhost:3000/emails/<id>/resend      or /sent, for an unknown email
 *   curl -X POST localhost:3000/resume                  after a pause
 *
 * It has no login, so it only listens on this computer.
 */
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import pg from 'pg';
import { createOutbox, OutboxError } from 'nodemailer-outbox';

const env = process.env;
const auth = { user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD };
const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
pool.on('error', (error) => console.error('Database:', error.message)); // without this, a lost idle connection ends the process

const outbox = createOutbox({
  db: pool,
  transport: { host: env.SMTP_HOST, port: Number(env.SMTP_PORT), secure: env.SMTP_PORT === '465', auth },
  imap: { host: env.IMAP_HOST, port: Number(env.IMAP_PORT), secure: env.IMAP_PORT === '993', auth },
});

// In a real app, tell a person: a chat message, a ticket, a row on an admin page.
// These can run twice for the same email, for example after a crash.
outbox.on('unknown', (email) => console.log(`Did "${email.subject}" to ${email.to} arrive? Answer for ${email.id}`));
outbox.on('duplicate', (email, { copies }) => console.log(`${email.to} got ${copies} copies of "${email.subject}"`));
outbox.on('failed', (email) => console.log(`Could not send ${email.id}: ${email.error}`));
outbox.on('paused', ({ reason, detail }) => console.log(`Sending is paused (${reason}): ${detail}`));
outbox.on('error', (error) => console.error('Outbox:', error.message));

async function createOrder({ email, item }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('INSERT INTO orders (email, item) VALUES ($1, $2) RETURNING id', [email, item]);
    const order = rows[0].id;
    const queued = await outbox.send(
      { key: `order-${order}`, from: auth.user, to: email, subject: `Order ${order}`, text: `Thank you for ordering: ${item}` },
      { tx: client },
    );
    await client.query('COMMIT');
    return { order, email: queued.id };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function handle(request) {
  const [, path, id, answer] = request.url.split('/');
  const route = `${request.method} ${path}`;
  if (route === 'POST orders') return createOrder(await json(request));
  if (route === 'GET emails') return outbox.get(id);
  if (route === 'POST emails') return outbox.resolve(id, answer);
  if (route === 'POST resume') return outbox.resume();
  return null;
}

await outbox.migrate();
await pool.query('CREATE TABLE IF NOT EXISTS orders (id serial PRIMARY KEY, email text NOT NULL, item text NOT NULL)');
outbox.start();

const server = createServer(async (request, response) => {
  try {
    const result = await handle(request);
    response.writeHead(result === null ? 404 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(result ?? null));
  } catch (error) {
    if (!(error instanceof OutboxError)) console.error(error);
    response.writeHead(error instanceof OutboxError ? 409 : 500).end(error instanceof OutboxError ? error.message : 'Something went wrong');
  }
});
server.listen(Number(env.PORT ?? 3000), '127.0.0.1', () => console.log(`Shop on http://localhost:${server.address().port}`));

// Let an email that is being sent finish. Otherwise it would come back as "unknown".
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    server.close();
    await outbox.stop();
    await pool.end();
  });
}
