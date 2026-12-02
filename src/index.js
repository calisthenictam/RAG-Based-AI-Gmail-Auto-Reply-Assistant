// Worker entry point: JSON API for the inbox page, Google OAuth callback, and the scheduled Gmail check.

import { getSetting, setSetting, applyRetention, logEvent } from './db.js';
import { safeEqual, randomToken } from './crypto.js';
import { oauthConfigured, buildAuthUrl, completeOAuth, disconnectGmail, GMAIL_SCOPES } from './gmail.js';
import { pollGmail, loadSamples, addTestEmail, sendReply, SendError } from './mailer.js';
import { processEmail } from './pipeline.js';
import {
  listDocuments,
  getDocument,
  saveDocument,
  deleteDocument,
  rebuildEmbeddings,
  UserError,
} from './rag/kb.js';
import { SAMPLE_DOCUMENTS } from './samples.js';
import { providerName } from './llm.js';
import { embeddingModelName } from './rag/embed.js';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const fail = (message, status = 400) => json({ error: message }, status);

function isLocal(url) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

/** Every /api route needs the ADMIN_TOKEN, except on localhost when no token is set. */
function checkAdmin(request, env, url) {
  if (!env.ADMIN_TOKEN) {
    return isLocal(url) ? null : fail('ADMIN_TOKEN is not set on the server. Add it as a secret before using the app.', 503);
  }
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return token && safeEqual(token, env.ADMIN_TOKEN) ? null : fail('Unauthorized', 401);
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/oauth/callback') return await oauthCallback(request, env, url);
      if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

      // Basic CSRF protection: browsers send Origin on POST/PUT/DELETE.
      if (request.method !== 'GET') {
        const origin = request.headers.get('origin');
        if (origin && origin !== url.origin) return fail('Cross-origin request blocked', 403);
      }
      const denied = checkAdmin(request, env, url);
      if (denied) return denied;
      return await route(request, env, url);
    } catch (err) {
      if (err instanceof UserError || err instanceof SendError) return fail(err.message, 400);
      const msg = String(err?.message || err);
      console.error('Request failed:', url.pathname, msg);
      if (/no such table/i.test(msg)) return fail('Database is not set up. Run the D1 migrations (see README).', 500);
      return fail(`Server error: ${msg.slice(0, 200)}`, 500);
    }
  },

  async scheduled(event, env, ctx) {
    const result = await pollGmail(env.DB, env);
    if (result.stored || result.error) console.log('Gmail check:', JSON.stringify(result));
    await applyRetention(env.DB, env.RETENTION_DAYS);
    await env.DB.prepare("DELETE FROM oauth_states WHERE created_at < datetime('now', '-1 hour')").run();
  },
};

async function route(request, env, url) {
  const db = env.DB;
  const m = request.method;
  const p = url.pathname;
  let match;

  // ---- status & settings ----
  if (p === '/api/status' && m === 'GET') {
    const counts = await db.prepare('SELECT status, COUNT(*) AS n FROM emails GROUP BY status').all();
    const docs = await db.prepare('SELECT COUNT(*) AS n FROM documents').first();
    return json({
      llmProvider: providerName(env),
      embeddingsProvider: env.EMBEDDINGS_PROVIDER || 'workers-ai',
      embeddingModel: embeddingModelName(env),
      gmail: {
        oauthConfigured: oauthConfigured(env),
        status: (await getSetting(db, 'gmail_status')) || 'not_connected',
        address: await getSetting(db, 'gmail_address'),
        scopes: GMAIL_SCOPES,
      },
      settings: {
        auto_send: (await getSetting(db, 'auto_send')) === 'true',
        include_cc: (await getSetting(db, 'include_cc')) === 'true',
      },
      retentionDays: Number(env.RETENTION_DAYS || 30),
      counts: Object.fromEntries(counts.results.map((r) => [r.status, r.n])),
      documents: docs.n,
    });
  }

  if (p === '/api/settings' && m === 'POST') {
    const body = await readJson(request);
    for (const key of ['auto_send', 'include_cc']) {
      if (typeof body[key] === 'boolean') await setSetting(db, key, body[key] ? 'true' : 'false');
    }
    return json({ ok: true });
  }

  // ---- emails ----
  if (p === '/api/emails' && m === 'GET') {
    const status = url.searchParams.get('status');
    const where = status ? 'WHERE status = ?' : '';
    const stmt = db.prepare(
      `SELECT id, source, from_name, from_address, subject, substr(coalesce(question, body, ''), 1, 140) AS snippet,
              status, topic, answer_kind, received_at, replied_at, reply_mode
       FROM emails ${where} ORDER BY id DESC LIMIT 200`,
    );
    const { results } = await (status ? stmt.bind(status) : stmt).all();
    return json({ emails: results });
  }

  if (p === '/api/emails' && m === 'DELETE') {
    await db.batch([db.prepare('DELETE FROM email_events'), db.prepare('DELETE FROM emails')]);
    return json({ ok: true });
  }

  if ((match = p.match(/^\/api\/emails\/(\d+)$/)) && m === 'GET') {
    const id = Number(match[1]);
    const email = await db.prepare('SELECT * FROM emails WHERE id = ?').bind(id).first();
    if (!email) return fail('Email not found', 404);
    const events = await db.prepare('SELECT event, detail, created_at FROM email_events WHERE email_id = ? ORDER BY id').bind(id).all();
    const thread = email.gmail_thread_id
      ? await db
          .prepare(
            `SELECT id, from_name, from_address, subject, question, draft, status, received_at, replied_at, reply_mode
             FROM emails WHERE gmail_thread_id = ? ORDER BY id`,
          )
          .bind(email.gmail_thread_id)
          .all()
      : { results: [] };
    return json({
      email: { ...email, sources: email.sources_json ? JSON.parse(email.sources_json) : [] },
      events: events.results,
      thread: thread.results,
    });
  }

  if ((match = p.match(/^\/api\/emails\/(\d+)\/send$/)) && m === 'POST') {
    const body = await readJson(request);
    const result = await sendReply(db, env, Number(match[1]), { mode: 'manual', draft: body.draft });
    return json({ ok: true, ...result });
  }

  if ((match = p.match(/^\/api\/emails\/(\d+)\/reprocess$/)) && m === 'POST') {
    const id = Number(match[1]);
    const res = await db
      .prepare("UPDATE emails SET status = 'received', review_reason = NULL WHERE id = ? AND replied_at IS NULL AND status != 'sending'")
      .bind(id)
      .run();
    if (!res.meta.changes) return fail('This email was already replied to or is being sent');
    await logEvent(db, id, 'reprocess', 'Draft regenerated on request');
    return json({ email: await processEmail(db, env, id) });
  }

  if ((match = p.match(/^\/api\/emails\/(\d+)\/skip$/)) && m === 'POST') {
    const id = Number(match[1]);
    await db
      .prepare("UPDATE emails SET status = 'skipped', skip_reason = 'Skipped by owner' WHERE id = ? AND replied_at IS NULL AND status != 'sending'")
      .bind(id)
      .run();
    await logEvent(db, id, 'skipped', 'Skipped by owner');
    return json({ ok: true });
  }

  if (p === '/api/samples/load' && m === 'POST') {
    return json(await loadSamples(db, env));
  }
  if (p === '/api/samples/custom' && m === 'POST') {
    return json(await addTestEmail(db, env, await readJson(request)));
  }

  // ---- Gmail ----
  if (p === '/api/gmail/connect' && m === 'POST') {
    if (!oauthConfigured(env))
      return fail('Google OAuth is not configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and TOKEN_ENCRYPTION_KEY (see README).');
    const state = randomToken();
    await db.prepare('INSERT INTO oauth_states (state) VALUES (?)').bind(state).run();
    return json({ url: buildAuthUrl(env, url.origin, state) });
  }
  if (p === '/api/gmail/check' && m === 'POST') {
    return json(await pollGmail(db, env));
  }
  if (p === '/api/gmail/disconnect' && m === 'POST') {
    const result = await disconnectGmail(db, env);
    await setSetting(db, 'auto_send', 'false');
    return json({ ok: true, ...result });
  }

  // ---- knowledge base ----
  if (p === '/api/kb' && m === 'GET') return json({ documents: await listDocuments(db) });
  if (p === '/api/kb' && m === 'POST') {
    const id = await saveDocument(db, env, { ...(await readJson(request)), source_type: 'manual' });
    return json({ id });
  }
  if ((match = p.match(/^\/api\/kb\/(\d+)$/))) {
    const id = Number(match[1]);
    if (m === 'GET') {
      const doc = await getDocument(db, id);
      return doc ? json({ document: doc }) : fail('Document not found', 404);
    }
    if (m === 'PUT') {
      const existing = await getDocument(db, id);
      if (!existing) return fail('Document not found', 404);
      await saveDocument(db, env, { ...(await readJson(request)), source_type: existing.source_type, license: existing.license }, id);
      return json({ id });
    }
    if (m === 'DELETE') {
      await deleteDocument(db, id);
      return json({ ok: true });
    }
  }
  if (p === '/api/kb/seed-samples' && m === 'POST') {
    let added = 0;
    for (const doc of SAMPLE_DOCUMENTS) {
      const exists = await db.prepare('SELECT id FROM documents WHERE title = ?').bind(doc.title).first();
      if (!exists) {
        await saveDocument(db, env, doc);
        added++;
      }
    }
    return json({ added });
  }
  if (p === '/api/kb/rebuild' && m === 'POST') return json(await rebuildEmbeddings(db, env));
  if (p === '/api/kb/import-wikipedia' && m === 'POST') {
    const body = await readJson(request);
    return json(await importWikipedia(db, env, String(body.title || 'Cristiano Ronaldo')));
  }

  return fail('Not found', 404);
}

/** Google redirects here after the owner approves access. The one-time state proves the owner started it. */
async function oauthCallback(request, env, url) {
  const back = (msg, ok) =>
    Response.redirect(`${url.origin}/?${new URLSearchParams({ gmail: ok ? 'connected' : 'error', message: msg })}`, 302);
  const state = url.searchParams.get('state') || '';
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');
  if (!state) return back('Missing state parameter', false);
  const claim = await env.DB
    .prepare("DELETE FROM oauth_states WHERE state = ? AND created_at > datetime('now', '-15 minutes')")
    .bind(state)
    .run();
  if (!claim.meta.changes) return back('This sign-in link expired or was already used. Click "Connect Gmail" again.', false);
  if (error) return back(`Google sign-in was cancelled (${error})`, false);
  if (!code) return back('Google did not return an authorization code', false);
  try {
    const address = await completeOAuth(env.DB, env, url.origin, code);
    return back(`Connected ${address}`, true);
  } catch (err) {
    return back(err.message, false);
  }
}

/**
 * Import (or refresh) an English Wikipedia article through the official MediaWiki API.
 * Wikipedia text is licensed CC BY-SA 4.0; the URL and licence are stored for attribution.
 */
async function importWikipedia(db, env, title) {
  const clean = title.trim().slice(0, 200);
  if (!clean) throw new UserError('Enter a Wikipedia article title');
  const api = `https://en.wikipedia.org/w/api.php?${new URLSearchParams({
    action: 'query',
    prop: 'extracts|info|revisions',
    inprop: 'url',
    rvprop: 'timestamp',
    explaintext: '1',
    redirects: '1',
    titles: clean,
    format: 'json',
    formatversion: '2',
  })}`;
  const res = await fetch(api, {
    headers: { 'user-agent': env.WIKIPEDIA_USER_AGENT || 'RonaldoMailAssistant/1.0 (self-hosted knowledge-base refresh)' },
  });
  if (!res.ok) throw new UserError(`Wikipedia returned HTTP ${res.status}`);
  const data = await res.json();
  const page = data?.query?.pages?.[0];
  if (!page || page.missing || !page.extract) throw new UserError(`No Wikipedia article found for "${clean}"`);
  // Drop reference-style tail sections.
  const text = page.extract.split(/\n==\s*(See also|References|Notes|Further reading|External links)\s*==/)[0];
  const doc = {
    title: `Wikipedia: ${page.title}`,
    url: page.fullurl,
    // Date of the latest edit of the article = how current this text is.
    published_at: (page.revisions?.[0]?.timestamp || page.touched || new Date().toISOString()).slice(0, 10),
    source_type: 'wikipedia',
    license: 'CC BY-SA 4.0 (Wikipedia contributors)',
    text,
  };
  const existing = await db
    .prepare("SELECT id FROM documents WHERE url = ? AND source_type = 'wikipedia'")
    .bind(page.fullurl)
    .first();
  const id = await saveDocument(db, env, doc, existing ? existing.id : null);
  return { id, title: doc.title, chars: text.length, updated: Boolean(existing) };
}
