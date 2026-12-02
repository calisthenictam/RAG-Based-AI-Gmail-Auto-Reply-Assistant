// Rules that decide whether an incoming email should be skipped (never answered).
// These run BEFORE any AI call, so automated mail and loops never reach the model.

export const ASSISTANT_HEADER = 'X-CR-Assistant';

const NO_REPLY_PATTERN =
  /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|mailer-daemon|postmaster|bounce[s]?|notifications?|alerts?|newsletter|news|marketing|info-noreply)([+-_.].*)?@/i;

const BOUNCE_SUBJECT =
  /(delivery status notification|undeliverable|undelivered mail|mail delivery (failed|subsystem)|returned mail|failure notice|delivery failure)/i;

const AUTO_REPLY_SUBJECT = /^(auto(matic)?[- ]?reply|out of (the )?office|abwesenheit|absence|vacation reply)\b/i;

/**
 * @param {object} email   parsed email: fromAddress, subject, headers (lowercase keys), labelIds
 * @param {object} ctx     { connectedAddress }
 * @returns {{ skip: boolean, reason?: string }}
 */
export function checkIncoming(email, ctx = {}) {
  const from = (email.fromAddress || '').toLowerCase();
  const h = email.headers || {};
  const me = (ctx.connectedAddress || '').toLowerCase();
  const labels = email.labelIds || [];

  if (!from) return { skip: true, reason: 'No sender address' };
  if (me && from === me) return { skip: true, reason: 'Sent by the connected account itself' };
  if (labels.includes('SENT') || labels.includes('DRAFT')) return { skip: true, reason: 'Message is in Sent/Drafts' };
  if (labels.includes('SPAM') || labels.includes('TRASH')) return { skip: true, reason: 'Message is in Spam/Trash' };
  if (labels.includes('CATEGORY_PROMOTIONS') || labels.includes('CATEGORY_SOCIAL') || labels.includes('CATEGORY_FORUMS'))
    return { skip: true, reason: 'Gmail categorised it as promotions/social/forums' };

  if (h[ASSISTANT_HEADER.toLowerCase()]) return { skip: true, reason: 'Sent by this assistant (loop protection)' };
  if (NO_REPLY_PATTERN.test(from)) return { skip: true, reason: 'No-reply or system address' };

  const autoSubmitted = (h['auto-submitted'] || '').toLowerCase();
  if (autoSubmitted && autoSubmitted !== 'no') return { skip: true, reason: `Automated message (Auto-Submitted: ${autoSubmitted})` };

  const precedence = (h['precedence'] || '').toLowerCase();
  if (['bulk', 'list', 'junk', 'auto_reply'].includes(precedence))
    return { skip: true, reason: `Bulk or list mail (Precedence: ${precedence})` };

  if (h['list-id'] || h['list-unsubscribe']) return { skip: true, reason: 'Newsletter or mailing list' };
  if (h['x-autoreply'] || h['x-autorespond'] || h['x-auto-response-suppress'])
    return { skip: true, reason: 'Auto-reply headers present' };
  if ((h['return-path'] || '').trim() === '<>') return { skip: true, reason: 'Bounce message (empty Return-Path)' };
  if (/multipart\/report/i.test(h['content-type'] || '')) return { skip: true, reason: 'Delivery report' };
  if (BOUNCE_SUBJECT.test(email.subject || '')) return { skip: true, reason: 'Delivery failure notice' };
  if (AUTO_REPLY_SUBJECT.test(email.subject || '')) return { skip: true, reason: 'Auto-reply / out-of-office' };

  return { skip: false };
}

/**
 * Extra checks right before an AUTOMATIC send. Manual sends skip the rate limits
 * (a person decided) but still use the duplicate check in the database.
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function checkAutoSendLimits(db, email, env) {
  const perHour = Number(env.MAX_AUTO_REPLIES_PER_HOUR || 20);
  const perSender = Number(env.MAX_AUTO_REPLIES_PER_SENDER_PER_DAY || 3);

  const hour = await db
    .prepare("SELECT COUNT(*) AS n FROM emails WHERE reply_mode = 'auto' AND replied_at > datetime('now', '-1 hour')")
    .first();
  if (hour.n >= perHour) return { ok: false, reason: `Hourly auto-reply limit reached (${perHour})` };

  const sender = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM emails WHERE reply_mode = 'auto' AND from_address = ? AND replied_at > datetime('now', '-1 day')",
    )
    .bind(email.from_address)
    .first();
  if (sender.n >= perSender) return { ok: false, reason: `Daily auto-reply limit for this sender reached (${perSender})` };

  if (email.gmail_thread_id) {
    const recent = await db
      .prepare(
        "SELECT COUNT(*) AS n FROM emails WHERE gmail_thread_id = ? AND id != ? AND status = 'replied' AND replied_at > datetime('now', '-10 minutes')",
      )
      .bind(email.gmail_thread_id, email.id)
      .first();
    if (recent.n > 0) return { ok: false, reason: 'Already replied in this thread in the last 10 minutes (possible loop)' };
  }
  return { ok: true };
}
