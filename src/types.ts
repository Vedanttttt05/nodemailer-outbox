/** Anything that can run SQL: a pg client or pool, or a Prisma transaction wrapped by an adapter. */
export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/** The parts of a pg Pool the outbox uses. */
export interface Database extends Queryable {
  connect(): Promise<DatabaseClient>;
}

export interface DatabaseClient extends Queryable {
  release(destroy?: boolean): void;
  on(event: 'error', listener: (error: Error) => void): unknown;
  removeListener(event: 'error', listener: (error: Error) => void): unknown;
}

export type EmailState = 'queued' | 'sending' | 'sent' | 'failed' | 'unknown' | 'cancelled';

export interface AttachmentInput {
  /** Path of a file. It must still be there, unchanged, when the email is sent. */
  path: string;
  /** Name the recipient sees. Default: the file's own name. */
  filename?: string;
  contentType?: string;
  /** Content-ID, to show an image inside the HTML with `<img src="cid:...">`. */
  cid?: string;
}

export interface SendInput {
  /** Your name for this email, such as `invoice-1042`. The same key is never sent as a second email. */
  key: string;
  from: string;
  /** Exactly one recipient. */
  to: string;
  subject: string;
  html?: string;
  text?: string;
  attachments?: AttachmentInput[];
  /** Message-ID of the email this one replies to, to stay in its thread. */
  inReplyTo?: string;
  /** Message-IDs of the whole thread so far, oldest first. */
  references?: string[];
}

export type FailureReason = 'recipient' | 'sender' | 'content' | 'attachment' | 'connection' | 'other';

export interface EmailFailure {
  /**
   * recipient: the server refused RCPT TO. Its reply says why. That isn't always the address.
   * sender: the server refused MAIL FROM.
   * content: the server refused the email after reading it, or it is too large.
   * attachment: a file is missing, unreadable or changed.
   * connection: not reached, refused before the login, lost, or timed out.
   * other: such as a refused login, a sending limit, or a worker that never reported back.
   */
  reason: FailureReason;
  /** The SMTP reply code, such as 550. Null if the server did not reply. */
  replyCode: number | null;
}

export interface OutboxEmail {
  id: string;
  key: string;
  state: EmailState;
  from: string;
  to: string;
  subject: string;
  /** Use it as `inReplyTo` of a follow-up. */
  messageId: string;
  /** How many times a worker has picked this email up. */
  attempt: number;
  /** Why the last attempt did not succeed. */
  error: string | null;
  /** The same for your code. Null if there is no error, or if the attempt was made by version 0.1.0. */
  failure: EmailFailure | null;
  /** When a `failed` email is retried by itself. Null means it waits for `retry(id)`. */
  retryAt: Date | null;
  sentAt: Date | null;
  /** How we know it was sent: the SMTP reply, the copy in Sent, or the owner said so. */
  confirmedBy: 'smtp' | 'sent-folder' | 'owner' | null;
  unknownSince: Date | null;
  /** The last look in the Sent folder. "error" means it could not be checked, not that nothing was there. */
  sentCheck: { result: 'found' | 'not-found' | 'error'; at: Date; error: string | null } | null;
  createdAt: Date;
}

export interface PauseInfo {
  /**
   * login: refused credentials. limit: sending limit reached. blocked: the provider blocked the
   * account, or the server refuses the connection before the login.
   */
  reason: PauseReason;
  /** What the server said. */
  detail: string;
  since: Date;
}

export type PauseReason = 'login' | 'limit' | 'blocked';

export interface DuplicateInfo {
  /** How many copies went out, as far as we can tell. */
  copies: number;
  /** Which attempts they came from. */
  attempts: number[];
}

export interface OutboxEvents {
  /**
   * The server accepted the email, its copy was found in Sent, or the owner answered "sent".
   * `email.confirmedBy` says which. Saved only while a worker with a handler ran in the last 7 days.
   */
  sent: (email: OutboxEmail) => unknown;
  /** The Sent checks are over and we still can't tell. Decide with `resolve(id, ...)`. Fires again if a resend is refused. */
  unknown: (email: OutboxEmail) => unknown;
  /** The email was certainly not accepted, by any attempt, and no automatic retry is left. */
  failed: (email: OutboxEmail) => unknown;
  /** More than one copy of the email went out. */
  duplicate: (email: OutboxEmail, info: DuplicateInfo) => unknown;
  /** An account-wide problem stopped all sending until `resume()`. */
  paused: (info: PauseInfo) => unknown;
  /** Something went wrong inside the outbox, such as a lost database connection. It keeps running. */
  error: (error: Error) => unknown;
}

export type PasswordAuth = { user: string; pass: string };

export type OAuth2Auth = {
  type: 'OAuth2';
  user: string;
} & (
  | {
      clientId: string;
      clientSecret: string;
      refreshToken: string;
      /** Token endpoint. Default: Google's. */
      accessUrl?: string;
    }
  | {
      /** A token, or a function that returns a fresh one. `renew` is true after the server refused the last one. */
      accessToken: string | ((renew: boolean) => string | Promise<string>);
    }
);

export type Auth = PasswordAuth | OAuth2Auth;

export interface SmtpSettings {
  host: string;
  port: number;
  /** True for TLS from the start (port 465). False upgrades with STARTTLS if the server offers it. */
  secure: boolean;
  auth?: Auth;
  /** Refuse to send without STARTTLS when `secure` is false. */
  requireTLS?: boolean;
  /** Options for Node's `tls.connect()`. */
  tls?: import('node:tls').ConnectionOptions;
  /** Name used in EHLO. Default: this machine's host name. */
  name?: string;
}

export interface ImapSettings {
  host: string;
  port: number;
  secure: boolean;
  auth: Auth;
  tls?: import('node:tls').ConnectionOptions;
  /** Set this only if the server does not flag its Sent folder. It is never guessed. */
  sentFolder?: string;
}

export interface OutboxOptions {
  db: Database;
  transport: SmtpSettings;
  /** The mailbox that keeps a copy of every email `transport` sends. */
  imap: ImapSettings;
  retry?: {
    /** Give up after this many attempts that failed with a temporary error. Default 12. */
    maxAttempts?: number;
    /** Wait before the first retry. Doubles every time. Default 30 seconds. */
    baseDelayMs?: number;
    /** Longest wait between two retries. Default 4 hours. */
    maxDelayMs?: number;
  };
  /**
   * When to look in the Sent folder, in milliseconds after an email became `unknown`.
   * After the last one the `unknown` event fires. Default: 5s, 15s, 45s, 2, 5, 10, 20, 40 and 75 minutes.
   */
  sentChecks?: number[];
  /** Give up on one attempt after this long. Default 2 minutes. */
  sendTimeoutMs?: number;
  /** After this long without a result, an email being sent becomes `unknown`. Default 1.5 x sendTimeoutMs. */
  leaseMs?: number;
  /**
   * Asked before this process claims an email, also for retries and resends. Unless it returns true,
   * nothing is claimed, and it is asked again later. If it throws, you also get an `error` event.
   * It does not stop an email that is already being sent. Sent checks and events go on.
   */
  canSend?: () => boolean | Promise<boolean>;
  /** Emails sent at the same time by this process. Default 1. */
  concurrency?: number;
  /** How often to look for work. Default 1 second. */
  pollMs?: number;
}
