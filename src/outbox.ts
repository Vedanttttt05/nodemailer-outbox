import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { describeAttachment, fingerprint, loadAttachments } from './attachments.ts';
import type { SavedAttachment } from './attachments.ts';
import { Credentials } from './auth.ts';
import type { DeliveryResult } from './classify.ts';
import { Deadline } from './deadline.ts';
import { OutboxError, toError } from './errors.ts';
import { buildMessage, createMessageId, validate } from './message.ts';
import type { BuiltMessage } from './message.ts';
import { migrate } from './schema.ts';
import { checkSentFolder } from './sent-folder.ts';
import { deliver } from './smtp.ts';
import { Store, toEmail } from './store.ts';
import type { Alert, AlertKind, EmailRow, NewEmail } from './store.ts';
import type { FailureReason, OutboxEmail, OutboxEvents, OutboxOptions, PauseInfo, Queryable, SendInput } from './types.ts';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DEFAULT_SENT_CHECKS = [5 * SECOND, 15 * SECOND, 45 * SECOND, ...[2, 5, 10, 20, 40, 75].map((m) => m * MINUTE)];
/** For your functions. Shorter than the time after which an unhandled alert is given to another worker. */
const HANDLER_TIMEOUT_MS = MINUTE;
const MAX_LOOP_PAUSE_MS = 30 * SECOND;
/** Events that need a person. They have their own loop, so that many "sent" events or a slow handler can't delay them. */
const PROBLEMS: AlertKind[] = ['unknown', 'failed', 'duplicate', 'paused'];

export class Outbox {
  readonly #options: OutboxOptions;
  readonly #store: Store;
  readonly #smtpCredentials: Credentials | null;
  readonly #imapCredentials: Credentials;
  readonly #sendTimeoutMs: number;
  readonly #leaseMs: number;
  readonly #pollMs: number;
  readonly #handlers = new Map<keyof OutboxEvents, ((...args: any[]) => unknown)[]>();
  readonly #wakeUps = new Set<() => void>();
  #loops: Promise<void>[] = [];
  #running = false;

  constructor(options: OutboxOptions) {
    this.#options = options;
    this.#sendTimeoutMs = options.sendTimeoutMs ?? 2 * MINUTE;
    this.#leaseMs = options.leaseMs ?? this.#sendTimeoutMs * 1.5;
    this.#pollMs = options.pollMs ?? SECOND;
    const sentChecks = options.sentChecks ?? DEFAULT_SENT_CHECKS;
    const { maxAttempts = 12, baseDelayMs = 30 * SECOND, maxDelayMs = 240 * MINUTE } = options.retry ?? {};

    if (this.#leaseMs <= this.#sendTimeoutMs) {
      throw new OutboxError('INVALID_INPUT', 'leaseMs must be longer than sendTimeoutMs, or a slow send could outlive its lease');
    }
    if (sentChecks.length === 0 || sentChecks.some((ms, i) => !(ms > (sentChecks[i - 1] ?? 0)))) {
      throw new OutboxError('INVALID_INPUT', 'sentChecks must be a list of growing times in milliseconds');
    }
    this.#smtpCredentials = options.transport.auth ? new Credentials(options.transport.auth) : null;
    if (options.canSend !== undefined && typeof options.canSend !== 'function') {
      throw new OutboxError('INVALID_INPUT', 'canSend must be a function');
    }
    this.#imapCredentials = new Credentials(options.imap.auth);
    this.#store = new Store(options.db, {
      leaseMs: this.#leaseMs,
      sendTimeoutMs: this.#sendTimeoutMs,
      sentChecks,
      handlesSent: () => this.#handlers.has('sent'),
      maxAttempts,
      // Doubles each time, plus or minus 20% so that emails which failed together don't all return together.
      retryDelayMs: (failures) => Math.min(baseDelayMs * 2 ** (failures - 1), maxDelayMs) * (0.8 + Math.random() * 0.4),
    });
  }

  /** Creates the tables, or upgrades those of an older version. Call it when your app starts, before `start()`. */
  async migrate(): Promise<void> {
    await migrate(this.#options.db);
  }

  /**
   * Saves the email. A worker sends it later. With `tx` it is saved in your transaction, so it
   * exists only if your own data does.
   */
  async send(input: SendInput, options: { tx?: Queryable } = {}): Promise<OutboxEmail> {
    validate(input);
    // Read the files before touching the database, so your transaction doesn't wait for the disk.
    const files = await Promise.all((input.attachments ?? []).map(describeAttachment).map(tryFingerprint));
    const missing = files.find((file) => 'problem' in file);

    if (!missing) {
      const email = await this.#store.insert(toNewEmail(input, files as SavedAttachment[]), options.tx);
      if (email) {
        if (!options.tx) this.#wake();
        return toEmail(email);
      }
    }
    const existing = await this.#store.findByKey(input.key, options.tx);
    if (existing) {
      const differences = compare(existing, input, files);
      if (differences.length > 0) {
        throw new OutboxError('KEY_CONFLICT', `Key "${input.key}" already belongs to an email with a different ${differences.join(', ')}`);
      }
      return toEmail(existing);
    }
    if (missing) throw new OutboxError('ATTACHMENT_UNREADABLE', `Can't read attachment ${missing.path}: ${missing.problem}`);
    throw new Error(`The email with key "${input.key}" was deleted while it was being queued again`);
  }

  async get(id: string): Promise<OutboxEmail | null> {
    const email = await this.#store.get(id);
    return email && toEmail(email);
  }

  /** Finds an email by the key it was sent with. */
  async getByKey(key: string): Promise<OutboxEmail | null> {
    const email = await this.#store.findByKey(key);
    return email && toEmail(email);
  }

  /**
   * Stops a `queued` or `failed` email for good. Its key stays taken. Throws `WRONG_STATE` in any
   * other state, and `MAY_HAVE_BEEN_SENT` for a resend, because the first attempt may have gone out.
   */
  async cancel(id: string): Promise<OutboxEmail> {
    return toEmail(await this.#store.cancel(id));
  }

  /** Puts a `failed` email back into the queue. Safe, because no attempt of a failed email was accepted. */
  async retry(id: string): Promise<OutboxEmail> {
    const email = await this.#store.retry(id);
    this.#wake();
    return toEmail(email);
  }

  /**
   * The owner's answer for an `unknown` email.
   *
   * "sent" closes it. "resend" looks in the Sent folder one last time: if the email is there it
   * becomes `sent` and is not sent again, so check the returned state. If the folder can't be read,
   * it throws `SENT_CHECK_FAILED`, and `skipSentCheck` resends anyway, at the risk of a duplicate.
   */
  async resolve(id: string, answer: 'sent' | 'resend', options: { skipSentCheck?: boolean } = {}): Promise<OutboxEmail> {
    if (answer === 'sent') return toEmail(await this.#store.resolveSent(id));
    if (answer !== 'resend') throw new OutboxError('INVALID_INPUT', 'The answer must be "sent" or "resend"');

    const email = await this.#store.requireResendable(id);
    if (!options.skipSentCheck) {
      const result = (await this.#checkSent([email])).get(id)!;
      const checked = await this.#store.recordSentCheck(email, result);
      if (checked?.state === 'sent') return toEmail(checked);
      if ('error' in result) {
        throw new OutboxError('SENT_CHECK_FAILED', `Not resent, because the Sent folder could not be checked: ${result.error}`);
      }
    }
    const queued = await this.#store.resend(id, email.attempt);
    this.#wake();
    return toEmail(queued);
  }

  /** Why sending is paused, or null if it isn't. */
  async paused(): Promise<PauseInfo | null> {
    return this.#store.pauseInfo();
  }

  /** Starts sending again after a pause, in all workers. */
  async resume(): Promise<void> {
    await this.#store.resume();
    this.#wake();
  }

  /**
   * Except for `error`, events are kept in the database until a handler has finished without an
   * error. A crash in between means the handler runs again, so it may run twice for one event.
   */
  on<E extends keyof OutboxEvents>(event: E, handler: OutboxEvents[E]): this {
    this.#handlers.set(event, [...(this.#handlers.get(event) ?? []), handler]);
    return this;
  }

  /** Starts the worker in this process. Several processes can run one at the same time. */
  start(): void {
    if (this.#running) return;
    if (!this.#handlers.has('unknown')) {
      process.emitWarning('No "unknown" handler. Nobody will hear about emails that may not have been sent.', 'OutboxWarning');
    }
    this.#running = true;
    this.#loops = [
      ...Array.from({ length: this.#options.concurrency ?? 1 }, () => this.#loop(() => this.#sendNext())),
      this.#loop(() => this.#tidyUp()),
      this.#loop(() => this.#checkUnknown()),
      this.#loop(() => this.#deliverAlert(PROBLEMS)),
      this.#loop(() => this.#deliverAlert(['sent'])),
    ];
  }

  /** Stops taking new work and waits for what is already running, at most about one send timeout. */
  async stop(): Promise<void> {
    this.#running = false;
    this.#wake();
    await Promise.all(this.#loops);
    this.#loops = [];
  }

  // ---- Worker --------------------------------------------------------------------------------

  /** Repeats `work` until stop(). Pauses when there was nothing to do, and longer after errors. */
  async #loop(work: () => Promise<boolean>): Promise<void> {
    let errors = 0;
    let checkedTables = false;
    while (this.#running) {
      let didSomething = false;
      try {
        if (!checkedTables) await this.#store.requireCurrentTables();
        checkedTables = true;
        didSomething = await work();
        errors = 0;
      } catch (error) {
        errors++;
        this.#reportError(error);
      }
      if (!didSomething && this.#running) await this.#pause(Math.min(this.#pollMs * 2 ** Math.min(errors, 10), MAX_LOOP_PAUSE_MS));
    }
  }

  async #pause(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    this.#wakeUps.add(resolve);
    await promise;
    clearTimeout(timer);
    this.#wakeUps.delete(resolve);
  }

  #wake(): void {
    for (const wakeUp of this.#wakeUps) wakeUp();
  }

  async #sendNext(): Promise<boolean> {
    if (!(await this.#maySend())) return false;
    // Started before the claim, so it always ends before the lease the database hands out.
    const deadline = new Deadline(this.#sendTimeoutMs);
    const email = await this.#store.claim();
    if (!email) return false;
    // From here on the email is marked `sending` in the database, and that is committed.
    const result = await this.#attempt(email, deadline);
    await this.#saveResult(email, result);
    return true;
  }

  /** Asks `canSend`, but only if an email is due. Anything but a clear `true` means no. */
  async #maySend(): Promise<boolean> {
    if (!this.#options.canSend) return true;
    if (!(await this.#store.hasDueEmail())) return false;
    const answer = await withTimeout(Promise.resolve(this.#options.canSend()), HANDLER_TIMEOUT_MS, 'canSend took too long');
    return answer === true && this.#running; // stop() may have been called in the meantime
  }

  async #attempt(email: EmailRow, deadline: Deadline): Promise<DeliveryResult> {
    let message: BuiltMessage;
    let reason: FailureReason = 'attachment';
    try {
      const attachments = await loadAttachments(email.attachments);
      reason = 'other';
      message = await buildMessage(email, attachments);
    } catch (error) {
      return { kind: 'permanent', detail: toError(error).message, failure: { reason, replyCode: null } };
    }
    return deliver(this.#options.transport, this.#smtpCredentials, message, deadline);
  }

  /** Keeps trying while the lease lasts. After that the email becomes `unknown`, and Sent tells. */
  async #saveResult(email: EmailRow, result: DeliveryResult): Promise<void> {
    const lease = new Deadline(this.#leaseMs - this.#sendTimeoutMs);
    for (let pause = 100; ; pause *= 2) {
      try {
        return await this.#store.finishAttempt(email.id, email.attempt, result);
      } catch (error) {
        if (lease.remaining() <= pause) throw error;
        this.#reportError(error);
        await sleep(pause);
      }
    }
  }

  async #tidyUp(): Promise<boolean> {
    if (this.#handlers.has('sent')) await this.#store.noteSentHandler();
    const expired = await this.#store.expireLeases();
    const requeued = await this.#store.requeueFailed();
    if (requeued > 0) this.#wake();
    return expired + requeued > 0;
  }

  /** Looks for emails with an unclear result, and for second copies after a resend. */
  async #checkUnknown(): Promise<boolean> {
    const emails = await this.#store.claimSentChecks();
    if (emails.length === 0) return false;
    const results = await this.#checkSent(emails);
    for (const email of emails) await this.#store.recordSentCheck(email, results.get(email.id)!);
    const failed = [...results.values()].find((result) => 'error' in result);
    if (failed) this.#reportError(new Error(`Could not check the Sent folder: ${failed.error}`));
    return true;
  }

  #checkSent(emails: EmailRow[]) {
    return checkSentFolder(this.#options.imap, this.#imapCredentials, emails);
  }

  // ---- Events --------------------------------------------------------------------------------

  async #deliverAlert(kinds: AlertKind[]): Promise<boolean> {
    const handled = kinds.filter((kind) => this.#handlers.has(kind));
    if (handled.length === 0) return false;
    const alert = await this.#store.claimAlert(handled);
    if (!alert) return false;
    try {
      await withTimeout(this.#runHandlers(alert), HANDLER_TIMEOUT_MS, `The "${alert.kind}" handler took too long`);
    } catch (error) {
      this.#reportError(error);
      await this.#store.alertFailed(alert.id);
      return true;
    }
    await this.#store.alertHandled(alert.id);
    return true;
  }

  async #runHandlers(alert: Alert): Promise<void> {
    const args = alert.kind === 'paused' ? [alert.info] : alert.kind === 'duplicate' ? [alert.email, alert.info] : [alert.email];
    for (const handler of this.#handlers.get(alert.kind) ?? []) await handler(...args);
  }

  #reportError(value: unknown): void {
    const error = toError(value);
    const handlers = this.#handlers.get('error');
    if (!handlers) return process.emitWarning(error.message, 'OutboxWarning');
    for (const handler of handlers) {
      try {
        // A handler that fails must not stop the worker, whether it throws now or later.
        Promise.resolve(handler(error)).catch((e) => process.emitWarning(toError(e).message, 'OutboxWarning'));
      } catch (e) {
        process.emitWarning(toError(e).message, 'OutboxWarning');
      }
    }
  }
}

type FileCheck = SavedAttachment | (ReturnType<typeof describeAttachment> & { problem: string });

async function tryFingerprint(attachment: ReturnType<typeof describeAttachment>): Promise<FileCheck> {
  try {
    return { ...attachment, ...(await fingerprint(attachment.path)) };
  } catch (error) {
    return { ...attachment, problem: toError(error).message };
  }
}

function toNewEmail(input: SendInput, attachments: SavedAttachment[]): NewEmail {
  return {
    id: randomUUID(),
    key: input.key,
    message_id: createMessageId(input.from),
    from_address: input.from,
    to_address: input.to,
    subject: input.subject,
    html: input.html ?? null,
    text: input.text ?? null,
    in_reply_to: input.inReplyTo ?? null,
    reference_ids: input.references ?? [],
    attachments,
  };
}

/** Names what differs between a saved email and a new send() with the same key. */
function compare(saved: EmailRow, input: SendInput, files: FileCheck[]): string[] {
  const same: Record<string, boolean> = {
    from: saved.from_address === input.from,
    to: saved.to_address === input.to,
    subject: saved.subject === input.subject,
    html: saved.html === (input.html ?? null),
    text: saved.text === (input.text ?? null),
    inReplyTo: saved.in_reply_to === (input.inReplyTo ?? null),
    references: JSON.stringify(saved.reference_ids) === JSON.stringify(input.references ?? []),
    attachments: saved.attachments.length === files.length && saved.attachments.every((a, i) => sameFile(a, files[i]!)),
  };
  return Object.keys(same).filter((field) => !same[field]);
}

function sameFile(saved: SavedAttachment, file: FileCheck): boolean {
  if (saved.path !== file.path || saved.filename !== file.filename) return false;
  if (saved.contentType !== file.contentType || saved.cid !== file.cid) return false;
  // The file may have been cleaned up after the email went out. Then its path has to be enough.
  return 'problem' in file || saved.sha256 === file.sha256;
}

async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(message)), ms);
  try {
    return await Promise.race([work, promise]);
  } finally {
    clearTimeout(timer);
  }
}
