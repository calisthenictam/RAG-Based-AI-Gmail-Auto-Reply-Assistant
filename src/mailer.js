// Receiving (polling Gmail, loading samples) and sending replies, with all safeguards.

import { checkIncoming, checkAutoSendLimits } from './safeguards.js';
import { processEmail, autoSendEnabled, composeReply, APOLOGY_REPLY } from './pipeline.js';
import { getSetting, logEvent } from './db.js';
import { listNewMessageIds, getMessage, buildReplyMime, sendGmailReply, GmailAuthError } from './gmail.js';
import { isValidEmail, parseAddressList } from './text.js';
import { SAMPLE_EMAILS } from './samples.js';

const MAX_NEW_PER_RUN = 5; // keeps each run inside the Workers free-plan subrequest/CPU limits

/** Store one parsed email. Returns the new row id, or null if this Gmail message was already stored. */
async function storeEmail(db, source, e, connectedAddress) {
  const res = await db
    .prepare(
      `INSERT INTO emails (source, gmail_message_id, gmail_thread_id, rfc_message_id, references_header,
         from_name, from_address, to_addresses, cc_addresses, subject, body, received_at, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'received')
       ON CONFLICT(gmail_message_id) DO NOTHING RETURNING id`,
    )
    .bind(
      source,
      e.gmailMessageId,
      e.threadId,
      e.rfcMessageId || null,
      e.references || null,
      e.fromName || null,
      e.fromAddress || null,
      e.to || null,
      e.cc || null,
      e.subject || '',
      e.body || '',
      e.receivedAt,
    )
    .first();
  if (!res) return null; // duplicate: already received earlier
  const id = res.id;
  await logEvent(db, id, 'received', `${source} message ${e.gmailMessageId}`);

  const check = checkIncoming(e, { connectedAddress });
  if (check.skip) {
    await db.prepare("UPDATE emails SET status = 'skipped', skip_reason = ? WHERE id = ?").bind(check.reason, id).run();
    await logEvent(db, id, 'skipped', check.reason);
  }
  return id;
}

/** Process an email, then auto-send if that is switched on and the draft passed every check. */
async function processAndMaybeSend(db, env, id) {
  let row = await processEmail(db, env, id);
  if (!(await autoSendEnabled(db))) return;

  // No answer passed the checks: rather than leave the sender waiting, send a short apology.
  // The suspect draft is never sent. The reason stays in review_reason and the log.
  let apology = false;
  if (row?.status === 'needs_review') {
    const email = await db.prepare('SELECT * FROM emails WHERE id = ?').bind(id).first();
    const res = await db
      .prepare("UPDATE emails SET status = 'drafted', answer_kind = 'apology', draft = ? WHERE id = ? AND status = 'needs_review'")
      .bind(composeReply(email, APOLOGY_REPLY, []), id)
      .run();
    if (res.meta.changes) {
      apology = true;
      await logEvent(db, id, 'apology', `No reliable answer (${email.review_reason}), sending an apology instead`);
      row = { status: 'drafted' };
    }
  }

  if (row?.status === 'drafted') {
    try {
      await sendReply(db, env, id, { mode: 'auto' });
    } catch (err) {
      await logEvent(db, id, 'auto_send_blocked', err.message);
      // Not sent (e.g. a rate limit): put it back in the review queue so a person sees it.
      if (apology) await db.prepare("UPDATE emails SET status = 'needs_review' WHERE id = ? AND status = 'drafted'").bind(id).run();
    }
  }
}

/** Scheduled check: fetch new Gmail messages, store, classify, draft, maybe send. */
export async function pollGmail(db, env) {
  if ((await getSetting(db, 'gmail_status')) !== 'connected') return { skipped: 'Gmail not connected' };
  const me = await getSetting(db, 'gmail_address');
  let ids;
  try {
    ids = await listNewMessageIds(db, env, { max: 25 });
  } catch (err) {
    console.warn('Gmail poll failed:', err.message);
    return { error: err.message, reconnect: err instanceof GmailAuthError };
  }

  // Filter out IDs we already have, in one query.
  let fresh = ids;
  if (ids.length) {
    const { results } = await db
      .prepare(`SELECT gmail_message_id FROM emails WHERE gmail_message_id IN (${ids.map(() => '?').join(',')})`)
      .bind(...ids)
      .all();
    const known = new Set(results.map((r) => r.gmail_message_id));
    fresh = ids.filter((id) => !known.has(id)).slice(0, MAX_NEW_PER_RUN);
  }

  let stored = 0;
  for (const gid of fresh) {
    try {
      const msg = await getMessage(db, env, gid);
      const id = await storeEmail(db, 'gmail', msg, me);
      if (!id) continue;
      stored++;
      const row = await db.prepare('SELECT status FROM emails WHERE id = ?').bind(id).first();
      if (row.status === 'received') await processAndMaybeSend(db, env, id);
    } catch (err) {
      console.warn('Failed to handle Gmail message', gid, err.message);
      if (err instanceof GmailAuthError) break;
    }
  }
  return { checked: ids.length, stored };
}

/** Add the built-in sample emails (mock-email mode). */
export async function loadSamples(db, env) {
  const created = [];
  for (const s of SAMPLE_EMAILS) {
    const e = {
      ...s,
      gmailMessageId: `sample-${s.key}`,
      threadId: `sample-thread-${s.thread || s.key}`,
      rfcMessageId: `<${s.key}@sample.local>`,
      receivedAt: new Date().toISOString(),
      labelIds: ['INBOX'],
    };
    const id = await storeEmail(db, 'sample', e, 'assistant@sample.local');
    if (id) created.push(id);
  }
  for (const id of created) {
    const row = await db.prepare('SELECT status FROM emails WHERE id = ?').bind(id).first();
    if (row.status === 'received') await processAndMaybeSend(db, env, id);
  }
  return { created: created.length };
}

/** Add one test email written in the app (mock-email mode). It is never really sent. */
export async function addTestEmail(db, env, { fromName, fromAddress, subject, body }) {
  const text = String(body || '').trim();
  if (!text) throw new SendError('Write a message first');
  const key = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const e = {
    gmailMessageId: `sample-${key}`,
    threadId: `sample-thread-${key}`,
    rfcMessageId: `<${key}@sample.local>`,
    receivedAt: new Date().toISOString(),
    labelIds: ['INBOX'],
    headers: {},
    fromName: String(fromName || 'Test Sender').slice(0, 100),
    fromAddress: String(fromAddress || 'tester@example.com').toLowerCase().slice(0, 200),
    to: 'assistant@sample.local',
    subject: String(subject || '(no subject)').slice(0, 300),
    body: text.slice(0, 20000),
  };
  const id = await storeEmail(db, 'sample', e, 'assistant@sample.local');
  const row = await db.prepare('SELECT status FROM emails WHERE id = ?').bind(id).first();
  if (row.status === 'received') await processAndMaybeSend(db, env, id);
  return { id };
}

/**
 * Send the reply for one email.
 * mode: 'manual' (a person clicked Send) or 'auto' (scheduled, only for clean drafts).
 * Sample emails are never really sent; they are marked "simulated".
 */
export async function sendReply(db, env, id, { mode = 'manual', draft = null } = {}) {
  const email = await db.prepare('SELECT * FROM emails WHERE id = ?').bind(id).first();
  if (!email) throw new SendError('Email not found');
  if (email.status === 'replied' || email.replied_at) throw new SendError('A reply was already sent for this email');
  if (email.status === 'skipped' && mode === 'auto') throw new SendError('Skipped emails are never auto-answered');

  const text = String(draft ?? email.draft ?? '').trim();
  if (!text) throw new SendError('There is no draft to send');
  if (text.length > 20000) throw new SendError('Draft is too long');

  const me = (await getSetting(db, 'gmail_address')) || '';
  const to = (email.from_address || '').toLowerCase();
  if (!isValidEmail(to)) throw new SendError('The sender address is not valid');
  if (me && to === me.toLowerCase()) throw new SendError('Refusing to reply to the connected account itself');

  if (mode === 'auto') {
    const limits = await checkAutoSendLimits(db, email, env);
    if (!limits.ok) throw new SendError(limits.reason);
  }

  // CC only if the owner switched that on. BCC recipients are never visible to us and never added.
  let cc = [];
  if ((await getSetting(db, 'include_cc')) === 'true') {
    cc = [...parseAddressList(email.to_addresses), ...parseAddressList(email.cc_addresses)].filter(
      (a) => a !== to && a !== me.toLowerCase() && isValidEmail(a),
    );
    cc = [...new Set(cc)].slice(0, 10);
  }

  // Claim the email atomically: only one request can move it to "sending".
  const allowed = mode === 'auto' ? ['drafted'] : ['drafted', 'needs_review', 'error', 'skipped'];
  const claim = await db
    .prepare(
      `UPDATE emails SET status = 'sending', draft = ?, updated_at = datetime('now')
       WHERE id = ? AND replied_at IS NULL AND status IN (${allowed.map(() => '?').join(',')})`,
    )
    .bind(text, id, ...allowed)
    .run();
  if (!claim.meta.changes) throw new SendError('This email is not ready to send (or is already being sent)');

  if (email.source === 'sample') {
    await markReplied(db, id, 'simulated', null);
    await logEvent(db, id, 'replied', `Simulated ${mode} send (sample email, nothing left this app)`);
    return { simulated: true };
  }

  try {
    const mime = buildReplyMime({
      from: me,
      to: email.from_name ? `"${email.from_name.replace(/["\\]/g, '')}" <${to}>` : to,
      cc,
      subject: email.subject,
      inReplyTo: email.rfc_message_id,
      references: email.references_header,
      body: text,
      automatic: mode === 'auto',
    });
    const sentId = await sendGmailReply(db, env, { threadId: email.gmail_thread_id, mime });
    await markReplied(db, id, mode, sentId);
    await logEvent(db, id, 'replied', `${mode} reply sent to ${to}${cc.length ? ` (cc ${cc.length})` : ''}, Gmail id ${sentId}`);
    return { sentId };
  } catch (err) {
    // We cannot be sure whether Gmail sent it, so a person must check before retrying.
    await db
      .prepare("UPDATE emails SET status = 'error', review_reason = ? WHERE id = ?")
      .bind(`Send failed: ${err.message}. Check the Gmail Sent folder before retrying.`, id)
      .run();
    await logEvent(db, id, 'send_failed', err.message);
    throw new SendError(`Sending failed: ${err.message}`);
  }
}

async function markReplied(db, id, mode, sentId) {
  await db
    .prepare(
      "UPDATE emails SET status = 'replied', reply_mode = ?, sent_message_id = ?, replied_at = datetime('now'), review_reason = NULL WHERE id = ?",
    )
    .bind(mode, sentId, id)
    .run();
}

export class SendError extends Error {}
