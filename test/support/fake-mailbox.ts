/**
 * A fake mail provider for tests: an SMTP server that files every accepted email in a Sent folder,
 * and a small IMAP server that serves that folder. It speaks only the parts of IMAP the tests need
 * and answers BAD to everything else, so an unexpected command shows up as an error.
 */
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { startFakeSmtp } from './fake-smtp.ts';
import type { FakeSmtp, SmtpHook } from './fake-smtp.ts';

export interface FakeMailboxOptions {
  /** How long an accepted email takes to show up in Sent. */
  sentDelayMs?: number;
  /** Accepted emails show up in Sent only after this, so a test doesn't depend on the computer's speed. */
  sentAfter?: Promise<void>;
  /** Changes the stored copy, like a provider that rewrites headers. */
  rewrite?: (source: string) => string;
  /** Header names SEARCH HEADER can find. Others match nothing. Default: all headers. */
  searchableHeaders?: string[];
  /** Answer NO to every SEARCH. */
  refuseSearch?: boolean;
  /** List the Sent folder without its \Sent flag. */
  hideSentFlag?: boolean;
  /** Drop IMAP connections once this many emails were accepted. */
  dropImapAfter?: number;
  /** Called for every IMAP command. "drop" cuts the connection, another string is the answer after the tag. */
  onImap?: (command: string) => string | void;
  onSmtp?: SmtpHook;
  /** Accept OAuth2 logins with exactly this token, over SMTP and IMAP. */
  accessToken?: () => string;
}

export interface FakeMailbox {
  smtpPort: number;
  imapPort: number;
  smtp: FakeSmtp;
  /** Every email the SMTP server accepted. This is the truth, whatever the client believes. */
  accepted: string[];
  /** Change options while running, for example to repair IMAP. */
  options: FakeMailboxOptions;
  close(): Promise<void>;
}

export const FAKE_AUTH = { user: 'owner@example.test', pass: 'fake-password' };
const SENT_FOLDER = '[Gmail]/Gesendet'; // localized on purpose: the name must not matter

interface StoredMessage {
  uid: number;
  source: string;
}

export async function startFakeMailbox(initial: FakeMailboxOptions = {}): Promise<FakeMailbox> {
  const options = { ...initial };
  // The folder already holds an older email, as a real one would.
  const sent: StoredMessage[] = [{ uid: 41, source: 'Subject: older email\r\nMessage-ID: <old@example.test>\r\n\r\nhi\r\n' }];
  let uidNext = 42;
  const imapSockets = new Set<net.Socket>();
  const timers = new Set<NodeJS.Timeout>();

  const smtp = await startFakeSmtp({
    auth: FAKE_AUTH,
    ...(options.accessToken && { accessToken: options.accessToken }),
    ...(options.onSmtp && { hook: options.onSmtp }),
    onAccepted(source) {
      const show = () => void sent.push({ uid: uidNext++, source: options.rewrite?.(source) ?? source });
      if (options.sentAfter) void options.sentAfter.then(show);
      else {
        const timer = setTimeout(() => {
          timers.delete(timer);
          show();
        }, options.sentDelayMs ?? 0);
        timers.add(timer);
      }
      if (options.dropImapAfter !== undefined && smtp.accepted.length >= options.dropImapAfter) {
        for (const socket of imapSockets) socket.destroy();
      }
    },
  });

  const imap = net.createServer((socket) => {
    imapSockets.add(socket);
    socket.on('close', () => imapSockets.delete(socket));
    socket.on('error', () => {});
    serveImap(socket, sent, () => uidNext, options);
  });
  await new Promise<void>((resolve) => imap.listen(0, '127.0.0.1', () => resolve()));

  return {
    smtpPort: smtp.port,
    imapPort: (imap.address() as AddressInfo).port,
    smtp,
    accepted: smtp.accepted,
    options,
    async close() {
      for (const timer of timers) clearTimeout(timer);
      for (const socket of imapSockets) socket.destroy();
      await Promise.all([smtp.close(), new Promise<void>((resolve) => imap.close(() => resolve()))]);
    },
  };
}

function serveImap(socket: net.Socket, sent: StoredMessage[], uidNext: () => number, options: FakeMailboxOptions): void {
  let buffer = '';
  let command = '';
  let announced = 0;
  const send = (line: string): void => void socket.write(line + '\r\n');
  send('* OK fake IMAP ready');

  socket.on('data', (chunk) => {
    buffer += chunk.toString('latin1');
    for (;;) {
      const end = buffer.indexOf('\r\n');
      if (end < 0) return;
      const line = buffer.slice(0, end);
      const literal = /\{(\d+)(\+?)\}$/.exec(line);
      if (literal) {
        // A literal: "{5}" CRLF, then five raw bytes, then the rest of the command.
        const size = Number(literal[1]);
        if (buffer.length < end + 2 + size) {
          if (!literal[2] && buffer.length === end + 2) send('+ go ahead');
          return;
        }
        const text = buffer.slice(end + 2, end + 2 + size);
        command += line.slice(0, literal.index) + JSON.stringify(text);
        buffer = buffer.slice(end + 2 + size);
        continue;
      }
      buffer = buffer.slice(end + 2);
      const full = command + line;
      command = '';
      handle(full);
    }
  });

  function handle(line: string): void {
    const [tag = '*', rawName = '', ...rest] = line.split(' ');
    let name = rawName.toUpperCase();
    let args = rest.join(' ');
    if (name === 'UID') {
      const [sub = '', ...more] = rest;
      name = `UID ${sub.toUpperCase()}`;
      args = more.join(' ');
    }
    const ok = (text = 'done') => send(`${tag} OK ${text}`);
    const instead = options.onImap?.(name);
    if (instead === 'drop') return void socket.destroy();
    if (instead) return send(`${tag} ${instead}`);

    switch (name) {
      case 'CAPABILITY':
        send('* CAPABILITY IMAP4rev1 SPECIAL-USE X-GM-EXT-1 SASL-IR AUTH=XOAUTH2');
        return ok();
      case 'AUTHENTICATE': {
        const token = Buffer.from(words(args)[1] ?? '', 'base64').toString();
        return options.accessToken && token.includes(`auth=Bearer ${options.accessToken()}\x01`)
          ? ok()
          : send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
      }
      case 'LOGIN': {
        const [user, pass] = words(args);
        return user === FAKE_AUTH.user && pass === FAKE_AUTH.pass
          ? ok()
          : send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
      }
      case 'LIST':
        // A bare LIST "" "" only asks for the hierarchy delimiter.
        if (words(args).at(-1) === '') send('* LIST (\\Noselect) "/" ""');
        else {
          send('* LIST (\\HasNoChildren) "/" "INBOX"');
          send(`* LIST (\\HasNoChildren${options.hideSentFlag ? '' : ' \\Sent'}) "/" "${SENT_FOLDER}"`);
        }
        return ok();
      case 'LSUB':
        return ok();
      case 'SELECT':
      case 'EXAMINE':
        if (words(args)[0] !== SENT_FOLDER) return send(`${tag} NO no such folder`);
        announced = sent.length;
        send('* FLAGS (\\Seen)');
        send(`* ${sent.length} EXISTS`);
        send('* OK [UIDVALIDITY 1] ok');
        send(`* OK [UIDNEXT ${uidNext()}] ok`);
        return ok(`[${name === 'EXAMINE' ? 'READ-ONLY' : 'READ-WRITE'}] done`);
      case 'NOOP':
        // As in real IMAP, a session learns about new messages only when the server says so.
        if (sent.length !== announced) {
          announced = sent.length;
          send(`* ${announced} EXISTS`);
        }
        return ok();
      case 'FETCH':
      case 'UID FETCH': {
        const [range = '', ...what] = args.split(' ');
        const fields = /HEADER\.FIELDS \(([^)]*)\)/i.exec(what.join(' '))?.[1]?.split(' ') ?? [];
        for (const [index, message] of visible().entries()) {
          if (!inRange(name === 'FETCH' ? index + 1 : message.uid, range, name === 'FETCH' ? visible().length : (visible().at(-1)?.uid ?? 0))) continue;
          const block = pickHeaders(message.source, fields.map((f) => f.replaceAll('"', '')));
          send(`* ${index + 1} FETCH (UID ${message.uid} BODY[HEADER.FIELDS (${fields.join(' ')})] {${Buffer.byteLength(block)}}\r\n${block})`);
        }
        return ok();
      }
      case 'UID SEARCH': {
        if (options.refuseSearch) return send(`${tag} NO search is unavailable`);
        const matches = searchFolder(visible(), words(args), options.searchableHeaders);
        if (!matches) return send(`${tag} BAD unknown search key`);
        send(`* SEARCH ${matches.map((m) => m.uid).join(' ')}`.trimEnd());
        return ok();
      }
      case 'LOGOUT':
        send('* BYE');
        ok();
        return void socket.end();
      default:
        return send(`${tag} BAD unknown command ${name}`);
    }
  }

  function visible(): StoredMessage[] {
    return sent.slice(0, announced);
  }

  /** "42:*" includes the newest message even when its number is below 42 (RFC 3501). */
  function inRange(number: number, range: string, highest: number): boolean {
    return range.split(',').some((part) => {
      const [a = 0, b = a] = part.split(':').map((v) => (v === '*' ? highest : Number(v)));
      return number >= Math.min(a, b) && number <= Math.max(a, b);
    });
  }
}

function searchFolder(messages: StoredMessage[], query: string[], searchable?: string[]): StoredMessage[] | null {
  const [key = '', first = '', second = ''] = query;
  switch (key.toUpperCase()) {
    case 'ALL':
      return messages;
    case 'HEADER': {
      const name = first.toLowerCase();
      if (searchable && !searchable.includes(name)) return [];
      return messages.filter((m) => headerValue(m.source, name)?.toLowerCase().includes(second.toLowerCase()));
    }
    case 'X-GM-RAW': {
      const wanted = /^rfc822msgid:<?([^<>]*)>?$/.exec(first)?.[1];
      return wanted ? messages.filter((m) => headerValue(m.source, 'message-id') === `<${wanted}>`) : null;
    }
    default:
      return null;
  }
}

function headerLines(source: string): string[] {
  return source.slice(0, source.indexOf('\r\n\r\n')).split(/\r\n(?![ \t])/);
}

function headerValue(source: string, name: string): string | undefined {
  const line = headerLines(source).find((l) => l.toLowerCase().startsWith(`${name}:`));
  return line?.slice(name.length + 1).replace(/\r\n[ \t]+/g, ' ').trim();
}

function pickHeaders(source: string, names: string[]): string {
  const wanted = names.map((n) => n.toLowerCase());
  const lines = headerLines(source).filter((l) => wanted.includes(l.slice(0, l.indexOf(':')).toLowerCase()));
  return lines.map((l) => l + '\r\n').join('') + '\r\n';
}

/** Splits IMAP arguments into words, removing quotes. */
function words(args: string): string[] {
  return [...args.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => m[2] ?? m[1]!.replace(/\\(.)/g, '$1'));
}
