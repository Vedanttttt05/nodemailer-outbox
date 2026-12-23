import { Readable } from 'node:stream';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import type { Credentials } from './auth.ts';
import { classify } from './classify.ts';
import type { DeliveryResult, Progress, SmtpError } from './classify.ts';
import type { Deadline } from './deadline.ts';
import type { BuiltMessage } from './message.ts';
import type { SmtpSettings } from './types.ts';

/**
 * Makes one attempt to hand the message to the SMTP server, over its own connection.
 * Never throws and never retries: it only reports what is known.
 */
export function deliver(
  settings: SmtpSettings,
  credentials: Credentials | null,
  message: BuiltMessage,
  deadline: Deadline,
): Promise<DeliveryResult> {
  return new Promise((resolve) => {
    let settled = false;
    let progress: Progress = 'connecting';

    const finish = (result: DeliveryResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result.kind === 'accepted') {
        connection.quit();
        // Don't wait long for the goodbye. The result is already known.
        setTimeout(() => connection.close(), 2000).unref();
      } else {
        connection.close();
      }
      resolve(result);
    };
    const fail = (problem: Error) => {
      const error = problem as SmtpError;
      const last = connection.lastServerResponse;
      if (progress === 'connecting' && error.responseCode === undefined && last && /^5\d\d[ -]/.test(last)) {
        // Nodemailer tries HELO after a refused EHLO. If the server hangs up then, the error lacks the reply.
        Object.assign(error, { message: `${error.message}: ${last}`, response: last, responseCode: Number(last.slice(0, 3)) });
      }
      finish(classify(error, progress));
    };

    // Nodemailer first reads from this stream after the server said "354 go ahead", right before it
    // writes the first byte. So until read() is called, the email definitely wasn't accepted.
    const body = new Readable({
      read() {
        if (progress === 'body') return;
        if (deadline.expired) {
          // This process was frozen and its lease may be over. Someone else may decide about the email now.
          this.destroy(new Error('Too late to start sending, the attempt has timed out'));
          return;
        }
        progress = 'body';
        this.push(message.raw);
        this.push(null);
      },
    });

    const { auth: _auth, ...options } = settings;
    const connection = new SMTPConnection({
      ...options,
      // Destroy the socket on close() instead of letting it finish sending what is buffered.
      socketCloseTimeout: 0,
    });
    // No 'end' listener: after a "421" reply Nodemailer emits 'end' first and reports the reply later.
    connection.on('error', fail);

    const timer = setTimeout(
      () => fail(Object.assign(new Error('The attempt timed out'), { code: 'ETIMEDOUT' })),
      deadline.remaining(),
    );

    const send = () => {
      if (settled) return;
      connection.send({ ...message.envelope, size: message.raw.length }, body, (error, info) => {
        if (error) fail(error);
        else finish({ kind: 'accepted', detail: info.response.slice(0, 1000) });
      });
    };
    connection.connect((error) => {
      if (error) return fail(error);
      progress = 'connected';
      if (!credentials || !connection.allowsAuth) return send();
      connection.login(credentials.forSmtp(), (loginError) => (loginError ? fail(loginError) : send()));
    });
  });
}
