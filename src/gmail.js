// Gmail API over plain HTTPS (no Google SDK needed in a Worker).
// Scopes: read messages + send messages. Nothing else.

import { getSetting, setSetting, deleteSettings } from './db.js';
import { encryptString, decryptString } from './crypto.js';
import {
  base64UrlDecode,
  base64UrlEncode,
  utf8ToBase64,
  encodeHeaderWord,
  headerSafe,
  htmlToText,
  parseAddress,
} from './text.js';
import { ASSISTANT_HEADER } from './safeguards.js';

export const GMAIL_SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'];

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

export class GmailAuthError extends Error {}
export class GmailApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function oauthConfigured(env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.TOKEN_ENCRYPTION_KEY);
}

export function redirectUri(env, origin) {
  return env.GOOGLE_REDIRECT_URI || `${origin}/oauth/callback`;
}

export function buildAuthUrl(env, origin, state) {
  const p = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(env, origin),
    response_type: 'code',
    scope: GMAIL_SCOPES.join(' '),
    access_type: 'offline', // we need a refresh token for the scheduled checks
    prompt: 'consent',
    include_granted_scopes: 'false',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

/** Exchange the one-time code for tokens, store the encrypted refresh token, return the account address. */
export async function completeOAuth(db, env, origin, code) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(env, origin),
      grant_type: 'authorization_code',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new GmailAuthError(`Google rejected the sign-in (${data.error || res.status})`);
  if (!data.refresh_token) throw new GmailAuthError('Google did not return a refresh token. Remove the app at myaccount.google.com/permissions and connect again.');
  const granted = String(data.scope || '').split(' ');
  const missing = GMAIL_SCOPES.filter((s) => !granted.includes(s));
  if (missing.length) throw new GmailAuthError(`Missing permission(s): ${missing.join(', ')}. Tick both boxes on the Google consent screen.`);

  const profile = await gmailFetch(data.access_token, '/profile');
  await setSetting(db, 'gmail_refresh_token', await encryptString(env.TOKEN_ENCRYPTION_KEY, data.refresh_token));
  await setSetting(db, 'gmail_address', profile.emailAddress.toLowerCase());
  await setSetting(db, 'gmail_connected_at', String(Math.floor(Date.now() / 1000)));
  await setSetting(db, 'gmail_status', 'connected');
  cachedToken = { token: data.access_token, expires: Date.now() + (data.expires_in - 60) * 1000 };
  return profile.emailAddress;
}

let cachedToken = null;

export async function getAccessToken(db, env) {
  if (cachedToken && cachedToken.expires > Date.now()) return cachedToken.token;
  const enc = await getSetting(db, 'gmail_refresh_token');
  if (!enc) throw new GmailAuthError('Gmail is not connected');
  const refresh = await decryptString(env.TOKEN_ENCRYPTION_KEY, enc);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: refresh,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.error === 'invalid_grant') {
      // Token expired or was revoked (e.g. 7-day limit for apps in "Testing" mode).
      await setSetting(db, 'gmail_status', 'reconnect_needed');
      throw new GmailAuthError('Gmail access expired or was revoked. Please connect Gmail again.');
    }
    throw new GmailApiError(`Could not refresh Gmail access (${data.error || res.status})`, res.status);
  }
  cachedToken = { token: data.access_token, expires: Date.now() + (data.expires_in - 60) * 1000 };
  return cachedToken.token;
}

async function gmailFetch(token, path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers || {}) },
  });
  if (res.ok) return res.json();
  const body = await res.json().catch(() => ({}));
  const reason = body?.error?.errors?.[0]?.reason || body?.error?.status || '';
  if (res.status === 401) throw new GmailAuthError('Gmail access token was rejected');
  if (res.status === 429 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded')
    throw new GmailApiError('Gmail API rate limit reached - will retry on the next check', 429);
  throw new GmailApiError(`Gmail API error ${res.status} ${reason}`.trim(), res.status);
}

/** IDs of inbox messages received after the account was connected (oldest first). */
export async function listNewMessageIds(db, env, { max = 20 } = {}) {
  const token = await getAccessToken(db, env);
  const since = (await getSetting(db, 'gmail_connected_at')) || String(Math.floor(Date.now() / 1000));
  const q = `in:inbox -from:me after:${since}`;
  const data = await gmailFetch(token, `/messages?${new URLSearchParams({ q, maxResults: String(max) })}`);
  return (data.messages || []).map((m) => m.id).reverse();
}

export async function getMessage(db, env, id) {
  const token = await getAccessToken(db, env);
  return parseGmailMessage(await gmailFetch(token, `/messages/${encodeURIComponent(id)}?format=full`));
}

/** Turn the Gmail API JSON into the fields we store. */
export function parseGmailMessage(msg) {
  const headers = {};
  for (const h of msg.payload?.headers || []) headers[h.name.toLowerCase()] = h.value;
  const plain = [];
  const html = [];
  (function walk(part) {
    if (!part) return;
    if (part.filename) return; // attachment
    if (part.mimeType === 'text/plain' && part.body?.data) plain.push(base64UrlDecode(part.body.data));
    else if (part.mimeType === 'text/html' && part.body?.data) html.push(base64UrlDecode(part.body.data));
    (part.parts || []).forEach(walk);
  })(msg.payload);
  const from = parseAddress(headers['from']);
  return {
    gmailMessageId: msg.id,
    threadId: msg.threadId,
    labelIds: msg.labelIds || [],
    headers,
    fromName: from.name,
    fromAddress: from.address,
    to: headers['to'] || '',
    cc: headers['cc'] || '',
    subject: headers['subject'] || '',
    rfcMessageId: headers['message-id'] || '',
    references: headers['references'] || '',
    receivedAt: msg.internalDate ? new Date(Number(msg.internalDate)).toISOString() : new Date().toISOString(),
    body: plain.length ? plain.join('\n') : htmlToText(html.join('\n')),
  };
}

/** Build an RFC 2822 reply that stays in the same Gmail thread. */
export function buildReplyMime({ from, to, cc = [], subject, inReplyTo, references, body, automatic }) {
  const subj = /^re:/i.test(subject || '') ? subject : `Re: ${subject || ''}`.trim();
  const refs = [references, inReplyTo].filter(Boolean).join(' ').trim();
  const lines = [
    `From: ${headerSafe(from)}`,
    `To: ${headerSafe(to)}`,
    ...(cc.length ? [`Cc: ${headerSafe(cc.join(', '))}`] : []),
    `Subject: ${encodeHeaderWord(subj)}`,
    ...(inReplyTo ? [`In-Reply-To: ${headerSafe(inReplyTo)}`] : []),
    ...(refs ? [`References: ${headerSafe(refs)}`] : []),
    `${ASSISTANT_HEADER}: 1`,
    // RFC 3834: tells other auto-responders not to answer us (prevents ping-pong loops).
    ...(automatic ? ['Auto-Submitted: auto-replied', 'X-Auto-Response-Suppress: All'] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    utf8ToBase64(body).replace(/.{76}/g, '$&\r\n'),
  ];
  return lines.join('\r\n');
}

export async function sendGmailReply(db, env, { threadId, mime }) {
  const token = await getAccessToken(db, env);
  const res = await gmailFetch(token, '/messages/send', {
    method: 'POST',
    body: JSON.stringify({ raw: base64UrlEncode(mime), threadId }),
  });
  return res.id;
}

/** Revoke Google access and forget the stored token. */
export async function disconnectGmail(db, env) {
  const enc = await getSetting(db, 'gmail_refresh_token');
  let revoked = false;
  if (enc && env.TOKEN_ENCRYPTION_KEY) {
    try {
      const token = await decryptString(env.TOKEN_ENCRYPTION_KEY, enc);
      const res = await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }),
      });
      revoked = res.ok;
    } catch {
      revoked = false;
    }
  }
  cachedToken = null;
  await deleteSettings(db, ['gmail_refresh_token', 'gmail_address', 'gmail_connected_at', 'gmail_status']);
  return { revoked };
}
