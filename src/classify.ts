import type { PauseReason } from './types.ts';

/** What one attempt told us. Only `unclear` means the email may or may not have been accepted. */
export type DeliveryResult =
  | { kind: 'accepted'; detail: string }
  /** Not accepted, worth trying again. */
  | { kind: 'temporary'; detail: string }
  /** Not accepted, and the same email would be refused again. */
  | { kind: 'permanent'; detail: string }
  /** Not accepted, and no other email would be either. */
  | { kind: 'account'; reason: PauseReason; detail: string }
  | { kind: 'unclear'; detail: string };

/**
 * How far an attempt got.
 * connecting: up to the end of greeting, EHLO and STARTTLS. The server knows nothing about the email.
 * connected:  login, sender, recipient.
 * body:       the server may have the whole message.
 */
export type Progress = 'connecting' | 'connected' | 'body';

/** The fields Nodemailer sets on its errors. */
export interface SmtpError extends Error {
  code?: string;
  /** The code before Nodemailer replaced it, such as ECONNREFUSED or EOAUTH2. */
  originalCode?: string;
  responseCode?: number;
  response?: string;
}

/**
 * Decides what a failed attempt means. Nodemailer reports a lost connection the same way at every
 * step, so the caller has to say how far the attempt got.
 */
export function classify(error: SmtpError, progress: Progress): DeliveryResult {
  const detail = describe(error);
  const reply = error.responseCode;
  const refused = reply !== undefined && reply >= 400 && reply < 600;

  // This line is what the library is for: no clear reply after the body started means unknown.
  if (progress === 'body' && !refused) return { kind: 'unclear', detail };

  // The server refuses this connection, not this email. Every other email would get the same answer.
  if (progress === 'connecting' && refused && reply >= 500) return { kind: 'account', reason: 'blocked', detail };

  const reason = accountProblem(error);
  if (reason) return { kind: 'account', reason, detail };

  if (refused) {
    // 503 means the commands came in a wrong order. That is about the session, not the email.
    return { kind: reply >= 500 && reply !== 503 ? 'permanent' : 'temporary', detail };
  }
  // No reply and no body: an address or size Nodemailer itself refused, or a connection problem.
  const refusedLocally = error.code === 'EENVELOPE' || error.code === 'EMESSAGE';
  return { kind: refusedLocally ? 'permanent' : 'temporary', detail };
}

/**
 * Recognizes problems that would hit every email of this account.
 *
 * Codes from Google (knowledge.workspace.google.com, "Gmail SMTP errors and codes") and Microsoft
 * (learn.microsoft.com, "Non-delivery reports in Exchange Online"), read in December 2026.
 */
function accountProblem(error: SmtpError): PauseReason | null {
  const reply = error.responseCode;
  const text = error.response ?? '';
  // Only the code right after the reply number counts: "5.1.8.22" later on may be an IP address.
  const status = /^\d{3}[ -](\d\.\d+\.\d+)(?![.\d])/.exec(text)?.[1] ?? '';

  if (/^(5\.4\.5|5\.1\.90)$/.test(status)) return 'limit';
  if (/\bdaily\b.*\b(limit|quota)\b|\bsubmission quota\b/is.test(text)) return 'limit';
  if (/^(5\.1\.8|5\.7\.50[1-3]|5\.7\.70[58])$/.test(status)) return 'blocked';
  if (/sending email account has been .*suspended|email sending denied/is.test(text)) return 'blocked';

  if (reply === 530) return 'login'; // "Authentication required", at any step
  if (error.code !== 'EAUTH') return null;
  // 4xx during login, such as "454 Too many sign-in attempts", passes by itself.
  if (reply !== undefined) return reply >= 500 ? 'login' : null;
  // No reply: credentials are missing, or no OAuth2 token could be had.
  if (error.originalCode === undefined) return 'login';
  const tokenRefused = /invalid_grant|invalid_client|unauthorized_client|can't create new access token/i;
  return error.originalCode === 'EOAUTH2' && tokenRefused.test(error.message) ? 'login' : null;
}

export function describe(error: SmtpError): string {
  const code = error.originalCode ?? error.code;
  return `${code ? `${code}: ` : ''}${error.message}`.replace(/\s+/g, ' ').slice(0, 1000);
}
