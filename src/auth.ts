import type { SMTPConnectionAuth } from 'nodemailer';
import XOAuth2 from 'nodemailer/lib/xoauth2';
import type { Auth, OAuth2Auth } from './types.ts';

/** Turns our auth settings into what Nodemailer and ImapFlow expect. Keeps the OAuth2 token between logins. */
export class Credentials {
  readonly #auth: Auth;
  readonly #oauth2: XOAuth2 | null;

  constructor(auth: Auth) {
    this.#auth = auth;
    this.#oauth2 = 'type' in auth ? createOAuth2(auth) : null;
  }

  forSmtp(): SMTPConnectionAuth {
    if (this.#oauth2) return { type: 'OAUTH2', user: this.#auth.user, oauth2: this.#oauth2, method: 'XOAUTH2' };
    const { user, pass } = this.#auth as { user: string; pass: string };
    return { user, credentials: { user, pass } };
  }

  async forImap(renew = false): Promise<{ user: string; pass: string } | { user: string; accessToken: string }> {
    if (!this.#oauth2) return this.#auth as { user: string; pass: string };
    const oauth2 = this.#oauth2;
    const accessToken = await new Promise<string>((resolve, reject) => {
      oauth2.getToken(renew, (error, token) => (error || !token ? reject(error ?? new Error('No access token')) : resolve(token)));
    });
    return { user: this.#auth.user, accessToken };
  }

  get isOAuth2(): boolean {
    return this.#oauth2 !== null;
  }
}

function createOAuth2(auth: OAuth2Auth): XOAuth2 {
  if (!('accessToken' in auth)) {
    const { user, clientId, clientSecret, refreshToken, accessUrl } = auth;
    return new XOAuth2({ user, clientId, clientSecret, refreshToken, accessUrl });
  }
  const { user, accessToken } = auth;
  if (typeof accessToken === 'string') return new XOAuth2({ user, accessToken });
  return new XOAuth2({
    user,
    provisionCallback: (_user, renew, callback) => {
      Promise.resolve()
        .then(() => accessToken(renew))
        .then(
          // Marked as already expired, so your function is asked every time and can do its own caching.
          (token) => callback(null, token, 1),
          (error) => callback(error instanceof Error ? error : new Error(String(error))),
        );
    },
  });
}
