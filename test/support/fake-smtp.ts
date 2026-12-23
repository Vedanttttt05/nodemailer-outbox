/**
 * A small SMTP server that a test can interrupt at every step. `accepted` is the truth in all tests:
 * the emails this server took responsibility for, whatever the client or the database believes.
 */
import net from 'node:net';
import type { AddressInfo } from 'node:net';

/**
 * connect .. data: a command arrived, not answered yet.
 * body:     the first bytes of the message arrived.
 * message:  all of it arrived, not accepted yet.
 * accepted: the email counts as accepted, but the client has not been told.
 * replied:  the client has been told.
 *
 * "starttls" is not in the list, because the server doesn't offer STARTTLS unless a hook does.
 */
export const SMTP_STEPS = [
  'connect',
  'ehlo',
  'auth',
  'mail',
  'rcpt',
  'data',
  'body',
  'message',
  'accepted',
  'replied',
] as const;
export type SmtpStep = (typeof SMTP_STEPS)[number] | 'starttls';

/** "drop" cuts the connection. A string is sent as the reply instead of the normal one. */
export type SmtpHook = (step: SmtpStep, session: SmtpSession) => string | void | Promise<string | void>;

export interface SmtpSession {
  /** Counts connections, starting at 1. */
  connection: number;
  recipient: string;
}

export interface FakeSmtpOptions {
  auth: { user: string; pass: string };
  /** Accepts XOAUTH2 with exactly the token this returns. */
  accessToken?: () => string;
  hook?: SmtpHook;
  onAccepted?: (source: string) => void;
}

export async function startFakeSmtp(options: FakeSmtpOptions) {
  const accepted: string[] = [];
  const sockets = new Set<net.Socket>();
  const counts = { connections: 0, logins: 0 };
  let hook: SmtpHook = options.hook ?? (() => {});

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    void serve(socket);
  });

  async function serve(socket: net.Socket): Promise<void> {
    const session: SmtpSession = { connection: ++counts.connections, recipient: '' };
    const lines = lineReader(socket);
    const reply = (text: string) => void (socket.writable && socket.write(text + '\r\n'));
    /** Returns false if the step was answered by the hook. */
    const step = async (name: SmtpStep): Promise<boolean> => {
      const instead = await hook(name, session);
      if (instead === 'drop') socket.destroy();
      else if (instead) reply(instead);
      return !instead;
    };

    if (!(await step('connect'))) return void socket.end();
    reply('220 fake.test ESMTP');
    for (;;) {
      const line = await lines.next();
      if (line === null) return;
      const command = line.split(' ')[0]!.toUpperCase();
      if (command === 'EHLO') {
        if (await step('ehlo')) reply('250-fake.test\r\n250-AUTH PLAIN XOAUTH2\r\n250 SIZE 26214400');
      } else if (command === 'HELO') {
        // What clients try after a refused EHLO. The same step, so a hook refuses both.
        if (await step('ehlo')) reply('250 fake.test');
      } else if (command === 'STARTTLS') {
        if (await step('starttls')) reply('454 4.7.0 TLS not available');
      } else if (command === 'AUTH') {
        counts.logins++;
        if (await step('auth')) await authenticate(line, lines, reply);
      } else if (command === 'MAIL') {
        if (await step('mail')) reply('250 2.1.0 OK');
      } else if (command === 'RCPT') {
        session.recipient = /<(.*)>/.exec(line)?.[1] ?? '';
        if (await step('rcpt')) reply('250 2.1.5 OK');
      } else if (command === 'DATA') {
        if (!(await step('data'))) continue;
        reply('354 Go ahead');
        const source = await readBody(lines, () => step('body'));
        if (source === null || !(await step('message'))) continue;
        accepted.push(source);
        options.onAccepted?.(source);
        if (await step('accepted')) reply('250 2.0.0 OK fake');
        await step('replied');
      } else if (command === 'QUIT') {
        reply('221 2.0.0 closing');
        return void socket.end();
      } else {
        reply('502 5.5.1 Unknown command');
      }
    }
  }

  async function authenticate(line: string, lines: LineReader, reply: (text: string) => void): Promise<void> {
    const [, method, encoded = ''] = line.split(' ');
    const decoded = Buffer.from(encoded, 'base64').toString();
    if (method === 'XOAUTH2') {
      if (options.accessToken && decoded.includes(`auth=Bearer ${options.accessToken()}\x01`)) return reply('235 2.7.0 Accepted');
      reply(`334 ${Buffer.from('{"status":"400"}').toString('base64')}`);
      await lines.next();
    } else if (decoded === `\0${options.auth.user}\0${options.auth.pass}`) {
      return reply('235 2.7.0 Accepted');
    }
    reply('535-5.7.8 Username and Password not accepted. For more information, go to\r\n535 5.7.8 https://example.test');
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    accepted,
    counts,
    setHook(next: SmtpHook) {
      hook = next;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type FakeSmtp = Awaited<ReturnType<typeof startFakeSmtp>>;

interface LineReader {
  next(): Promise<string | null>;
}

/** Hands out one line at a time, and null once the connection is gone. */
function lineReader(socket: net.Socket): LineReader {
  let buffer = '';
  let ended = false;
  let wake = () => {};
  socket.on('data', (chunk) => {
    buffer += chunk.toString('latin1');
    wake();
  });
  socket.on('close', () => {
    ended = true;
    wake();
  });
  return {
    async next() {
      for (;;) {
        const end = buffer.indexOf('\r\n');
        if (end >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          return line;
        }
        if (ended) return null;
        await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  };
}

/** Returns null if the message never ended. Like a real server, an unfinished message is thrown away. */
async function readBody(lines: LineReader, onStart: () => Promise<boolean>): Promise<string | null> {
  const body: string[] = [];
  for (;;) {
    const line = await lines.next();
    if (line === null) return null;
    if (body.length === 0 && line !== '.' && !(await onStart())) return null;
    if (line === '.') return Buffer.from(body.join('\r\n') + '\r\n', 'latin1').toString('utf8');
    body.push(line.startsWith('.') ? line.slice(1) : line);
  }
}
