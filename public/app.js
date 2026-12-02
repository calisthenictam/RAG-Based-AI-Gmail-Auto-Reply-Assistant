// Inbox page. Email content is untrusted, so everything is rendered with textContent (never innerHTML).

const $ = (sel) => document.querySelector(sel);
let token = '';
try { token = sessionStorage.getItem('adminToken') || ''; } catch { /* storage blocked */ }

let status = null;
let selectedId = null;

// ---------- helpers ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    showLogin();
    throw new Error('Please enter the admin token');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${isError ? ' err' : ''}`;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), isError ? 7000 : 3500);
}

async function run(button, fn) {
  if (button) button.disabled = true;
  try {
    return await fn();
  } catch (err) {
    toast(err.message, true);
  } finally {
    if (button) button.disabled = false;
  }
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return iso;
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString();
}

const STATUS_LABEL = {
  received: ['Received', ''],
  classified: ['Classified', ''],
  drafted: ['Draft ready', 'info'],
  needs_review: ['Needs review', 'warn'],
  skipped: ['Skipped', ''],
  sending: ['Sending…', 'info'],
  replied: ['Replied', 'ok'],
  error: ['Error', 'err'],
};

function chips(e) {
  const out = [];
  const [label, cls] = STATUS_LABEL[e.status] || [e.status, ''];
  out.push(h('span', { class: `chip ${cls}` }, label));
  if (e.topic === 'on_topic') out.push(h('span', { class: 'chip ok' }, 'On topic'));
  if (e.topic === 'off_topic') out.push(h('span', { class: 'chip' }, 'Off topic'));
  if (e.answer_kind === 'not_found') out.push(h('span', { class: 'chip warn' }, 'Not in KB'));
  if (e.answer_kind === 'apology') out.push(h('span', { class: 'chip warn' }, 'Apology sent'));
  if (e.source === 'sample') out.push(h('span', { class: 'chip' }, 'Sample'));
  if (e.reply_mode === 'simulated') out.push(h('span', { class: 'chip' }, 'Simulated send'));
  return out;
}

// ---------- login ----------
function showLogin() {
  $('#login').hidden = false;
  document.querySelectorAll('.tabpanel').forEach((p) => (p.hidden = true));
}
$('#login-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  token = $('#login-token').value.trim();
  try { sessionStorage.setItem('adminToken', token); } catch { /* ignore */ }
  $('#login').hidden = true;
  switchTab('inbox');
  init();
});

// ---------- tabs ----------
function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  for (const n of ['inbox', 'kb', 'settings']) $(`#tab-${n}`).hidden = n !== name;
  if (name === 'kb') loadKb();
  if (name === 'settings') renderSettings();
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

// ---------- status ----------
async function loadStatus() {
  status = await api('/api/status');
  const g = status.gmail;
  const chip = $('#gmail-chip');
  if (g.status === 'connected') {
    chip.textContent = `Gmail: ${g.address}`;
    chip.className = 'chip ok';
  } else if (g.status === 'reconnect_needed') {
    chip.textContent = 'Gmail: reconnect needed';
    chip.className = 'chip err';
  } else {
    chip.textContent = 'Gmail not connected (sample mode)';
    chip.className = 'chip';
  }
  $('#auto-send').checked = status.settings.auto_send;
  if (g.status === 'reconnect_needed') banner('Gmail access expired or was revoked. Open Settings and click "Connect Gmail".', 'err');
  if (status.llmProvider === 'mock') banner('Offline demo mode: answers use simple keyword rules instead of an AI model. Set LLM_PROVIDER to use a real model.');
}

function banner(text, kind = '') {
  const b = $('#banner');
  b.textContent = text;
  b.className = `banner ${kind}`;
  b.hidden = false;
}

$('#auto-send').addEventListener('change', async (ev) => {
  const on = ev.target.checked;
  if (on && !confirm('Turn on automatic replies?\n\nClean drafts for NEW emails will be sent without review. "Needs review" items still wait for you.')) {
    ev.target.checked = false;
    return;
  }
  await run(null, async () => {
    await api('/api/settings', { method: 'POST', body: JSON.stringify({ auto_send: on }) });
    toast(on ? 'Automatic replies are ON' : 'Automatic replies are OFF');
    await loadStatus();
  });
});

// ---------- inbox ----------
async function loadList() {
  const filter = $('#filter').value;
  const { emails } = await api(`/api/emails${filter ? `?status=${encodeURIComponent(filter)}` : ''}`);
  const list = $('#email-list');
  list.replaceChildren(
    ...emails.map((e) =>
      h(
        'li',
        {
          class: `email-item${e.id === selectedId ? ' active' : ''}`,
          tabindex: '0',
          onclick: () => openEmail(e.id),
          onkeydown: (ev) => ev.key === 'Enter' && openEmail(e.id),
        },
        h('div', { class: 'top' }, h('span', { class: 'from' }, e.from_name || e.from_address || '(unknown)'), h('span', { class: 'time' }, fmtTime(e.received_at))),
        h('div', { class: 'subject' }, e.subject || '(no subject)'),
        h('div', { class: 'snippet' }, (e.snippet || '').replace(/\s+/g, ' ')),
        h('div', { class: 'chips' }, chips(e)),
      ),
    ),
  );
  $('#list-empty').hidden = emails.length > 0;
}

$('#filter').addEventListener('change', () => run(null, loadList));
$('#btn-samples').addEventListener('click', (ev) =>
  run(ev.target, async () => {
    const r = await api('/api/samples/load', { method: 'POST' });
    toast(r.created ? `Added and processed ${r.created} sample emails` : 'Samples are already loaded');
    await loadList();
  }),
);
$('#btn-check').addEventListener('click', (ev) =>
  run(ev.target, async () => {
    const r = await api('/api/gmail/check', { method: 'POST' });
    if (r.skipped) toast(r.skipped + '. Use "Load samples" for the demo.');
    else if (r.error) toast(r.error, true);
    else toast(`Checked ${r.checked} message(s), ${r.stored} new`);
    await loadStatus();
    await loadList();
  }),
);

$('#btn-compose').addEventListener('click', () => {
  $('#compose').hidden = !$('#compose').hidden;
  if (!$('#compose').hidden) $('#c-body').focus();
});
$('#c-cancel').addEventListener('click', () => ($('#compose').hidden = true));
$('#compose').addEventListener('submit', (ev) => {
  ev.preventDefault();
  run(ev.submitter, async () => {
    const r = await api('/api/samples/custom', {
      method: 'POST',
      body: JSON.stringify({ fromAddress: $('#c-from').value, subject: $('#c-subject').value, body: $('#c-body').value }),
    });
    $('#c-body').value = '';
    $('#compose').hidden = true;
    await openEmail(r.id);
  });
});

async function openEmail(id) {
  selectedId = id;
  $('#tab-inbox').classList.add('show-detail');
  document.querySelectorAll('.email-item').forEach((li) => li.classList.remove('active'));
  await run(null, async () => {
    const data = await api(`/api/emails/${id}`);
    renderDetail(data);
    await loadList();
  });
}

function renderDetail({ email: e, events, thread }) {
  const pane = $('#detail');
  const canSend = !e.replied_at && e.status !== 'sending';
  const draft = h('textarea', { class: 'draft', 'aria-label': 'Reply draft' });
  draft.value = e.draft || '';
  if (!canSend) draft.readOnly = true;

  const reason =
    e.status === 'skipped'
      ? h('div', { class: 'reason skip' }, `Skipped: ${e.skip_reason || ''}`)
      : e.review_reason
        ? h('div', { class: `reason${e.status === 'error' ? ' err' : ''}` }, e.review_reason)
        : null;

  const sendBtn = h('button', { class: 'btn primary', disabled: !canSend || null }, e.source === 'sample' ? 'Send reply (simulated)' : 'Send reply');
  sendBtn.addEventListener('click', () =>
    run(sendBtn, async () => {
      const to = e.from_address;
      const msg = e.source === 'sample' ? 'This is a sample email. The send is simulated and nothing leaves the app. Continue?' : `Send this reply to ${to}?`;
      if (!confirm(msg)) return;
      await api(`/api/emails/${e.id}/send`, { method: 'POST', body: JSON.stringify({ draft: draft.value }) });
      toast(e.source === 'sample' ? 'Marked as replied (simulated)' : `Reply sent to ${to}`);
      await openEmail(e.id);
    }),
  );
  const regenBtn = h('button', { class: 'btn', disabled: !canSend || null }, 'Regenerate draft');
  regenBtn.addEventListener('click', () =>
    run(regenBtn, async () => {
      await api(`/api/emails/${e.id}/reprocess`, { method: 'POST' });
      await openEmail(e.id);
    }),
  );
  const skipBtn = h('button', { class: 'btn', disabled: !canSend || e.status === 'skipped' || null }, 'Skip (no reply)');
  skipBtn.addEventListener('click', () =>
    run(skipBtn, async () => {
      await api(`/api/emails/${e.id}/skip`, { method: 'POST' });
      await openEmail(e.id);
    }),
  );

  const sources = e.sources || [];
  const parts = [
    h('button', { class: 'btn back', onclick: () => $('#tab-inbox').classList.remove('show-detail') }, '← Inbox'),
    h(
      'div',
      { class: 'detail-head' },
      h(
        'div',
        {},
        h('h2', {}, e.subject || '(no subject)'),
        h('div', { class: 'muted small' }, `From ${e.from_name ? `${e.from_name} <${e.from_address}>` : e.from_address} · ${fmtTime(e.received_at)}`),
        e.cc_addresses ? h('div', { class: 'muted small' }, `Cc: ${e.cc_addresses}`) : null,
      ),
      h('div', { class: 'chips' }, chips(e)),
    ),
    reason,

    h(
      'div',
      { class: 'card' },
      h('h3', {}, 'Question (new text)'),
      h('pre', { class: 'body-text' }, e.question || e.body || '(empty)'),
      e.body && e.question && e.body.trim() !== e.question.trim()
        ? h('details', {}, h('summary', {}, 'Show full email including quoted history'), h('pre', { class: 'body-text muted' }, e.body))
        : null,
      e.classifier_note ? h('p', { class: 'muted small' }, `Classifier: ${e.classifier_note}`) : null,
    ),

    thread && thread.length > 1
      ? h(
          'div',
          { class: 'card' },
          h('h3', {}, `Conversation (${thread.length} messages)`),
          thread.flatMap((t) => [
            h(
              'div',
              { class: `thread-item${t.id === e.id ? ' current' : ''}` },
              h('div', { class: 'small' }, h('b', {}, t.from_name || t.from_address), ` · ${fmtTime(t.received_at)}`),
              h('div', { class: 'small muted' }, (t.question || '').slice(0, 300)),
            ),
            t.replied_at
              ? h(
                  'div',
                  { class: 'thread-item reply' },
                  h('div', { class: 'small' }, h('b', {}, 'Assistant reply'), ` · ${fmtTime(t.replied_at)}${t.reply_mode === 'simulated' ? ' (simulated)' : ''}`),
                  h('div', { class: 'small muted' }, (t.draft || '').slice(0, 300)),
                )
              : null,
          ]),
        )
      : null,

    h(
      'div',
      { class: 'card' },
      h('h3', {}, e.replied_at ? 'Reply sent' : 'Proposed reply'),
      draft,
      h('div', { class: 'draft-actions' }, sendBtn, regenBtn, skipBtn, e.replied_at ? h('span', { class: 'muted small' }, `Sent ${fmtTime(e.replied_at)} (${e.reply_mode})`) : null),
    ),

    h(
      'div',
      { class: 'card' },
      h('h3', {}, `Retrieved sources (${sources.length})`),
      sources.length
        ? sources.map((s) =>
            h(
              'div',
              { class: 'source' },
              h(
                'div',
                { class: 'meta' },
                h('b', {}, s.title),
                s.used ? h('span', { class: 'chip ok' }, 'Used in answer') : h('span', { class: 'chip' }, 'Not used'),
                h('span', { class: 'chip' }, `score ${s.score}`),
                s.published_at ? h('span', { class: 'muted small' }, `as of ${s.published_at}`) : null,
              ),
              s.url ? h('a', { href: s.url, target: '_blank', rel: 'noopener noreferrer', class: 'small' }, s.url) : null,
              h('p', { class: 'excerpt' }, s.excerpt),
            ),
          )
        : h('p', { class: 'muted' }, e.topic === 'off_topic' ? 'Off-topic emails do not search the knowledge base.' : 'No sources were retrieved.'),
    ),

    h(
      'div',
      { class: 'card' },
      h('h3', {}, 'Processing log'),
      h('ul', { class: 'timeline' }, events.map((ev) => h('li', {}, h('time', {}, fmtTime(ev.created_at)), h('span', {}, h('b', {}, ev.event), ev.detail ? ` – ${ev.detail}` : '')))),
    ),
  ];
  pane.replaceChildren(...parts.filter(Boolean));
  pane.scrollTop = 0;
}

// ---------- knowledge base ----------
async function loadKb() {
  await run(null, async () => {
    const { documents } = await api('/api/kb');
    $('#kb-rows').replaceChildren(
      ...(documents.length
        ? documents.map((d) =>
            h(
              'tr',
              {},
              h('td', {}, d.url ? h('a', { href: d.url, target: '_blank', rel: 'noopener noreferrer' }, d.title) : d.title, d.license ? h('div', { class: 'muted small' }, d.license) : null),
              h('td', {}, d.published_at || '–'),
              h('td', {}, d.source_type),
              h('td', {}, `${d.chunks}`, d.missing_embeddings ? h('div', { class: 'chip warn' }, `${d.missing_embeddings} without embedding`) : null),
              h(
                'td',
                {},
                h('div', { class: 'actions' },
                  h('button', { class: 'btn', onclick: () => editDoc(d.id) }, 'Edit'),
                  h('button', { class: 'btn danger', onclick: (ev) => removeDoc(ev.target, d) }, 'Delete'),
                ),
              ),
            ),
          )
        : [h('tr', {}, h('td', { colspan: '5', class: 'muted' }, 'No documents yet. Click "Add sample notes" or import from Wikipedia.'))]),
    );
  });
}

async function editDoc(id) {
  await run(null, async () => {
    const { document: d } = await api(`/api/kb/${id}`);
    $('#doc-id').value = d.id;
    $('#doc-title').value = d.title;
    $('#doc-url').value = d.url || '';
    $('#doc-date').value = d.published_at || '';
    $('#doc-text').value = d.text;
    $('#doc-form-title').textContent = `Edit: ${d.title}`;
    $('#doc-cancel').hidden = false;
    $('#doc-form').scrollIntoView({ behavior: 'smooth' });
  });
}

function resetDocForm() {
  $('#doc-form').reset();
  $('#doc-id').value = '';
  $('#doc-form-title').textContent = 'Add a document';
  $('#doc-cancel').hidden = true;
}
$('#doc-cancel').addEventListener('click', resetDocForm);

async function removeDoc(btn, d) {
  if (!confirm(`Delete "${d.title}" and its ${d.chunks} chunks from the knowledge base?`)) return;
  await run(btn, async () => {
    await api(`/api/kb/${d.id}`, { method: 'DELETE' });
    toast('Document deleted');
    await loadKb();
  });
}

$('#doc-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const id = $('#doc-id').value;
  const body = JSON.stringify({
    title: $('#doc-title').value,
    url: $('#doc-url').value,
    published_at: $('#doc-date').value,
    text: $('#doc-text').value,
  });
  run(ev.submitter, async () => {
    await api(id ? `/api/kb/${id}` : '/api/kb', { method: id ? 'PUT' : 'POST', body });
    toast('Document saved and indexed');
    resetDocForm();
    await loadKb();
  });
});

$('#btn-seed').addEventListener('click', (ev) =>
  run(ev.target, async () => {
    const r = await api('/api/kb/seed-samples', { method: 'POST' });
    toast(r.added ? `Added ${r.added} sample documents` : 'Sample notes are already in the knowledge base');
    await loadKb();
  }),
);
$('#btn-rebuild').addEventListener('click', (ev) =>
  run(ev.target, async () => {
    const r = await api('/api/kb/rebuild', { method: 'POST' });
    toast(`Updated ${r.updated} chunk(s)${r.remaining ? `, ${r.remaining} left – click again` : ''}`);
    await loadKb();
  }),
);
$('#wiki-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  run(ev.submitter, async () => {
    const r = await api('/api/kb/import-wikipedia', { method: 'POST', body: JSON.stringify({ title: $('#wiki-title').value }) });
    toast(`${r.updated ? 'Refreshed' : 'Imported'} ${r.title} (${Math.round(r.chars / 1000)}k characters)`);
    await loadKb();
  });
});

// ---------- settings ----------
function renderSettings() {
  if (!status) return;
  const g = status.gmail;
  $('#gmail-detail').textContent = !g.oauthConfigured
    ? 'Google OAuth is not configured on the server yet. The app runs in mock-email mode. See README, "Google OAuth setup".'
    : g.status === 'connected'
      ? `Connected to ${g.address}. New inbox messages are checked every 5 minutes.`
      : g.status === 'reconnect_needed'
        ? 'Access expired or was revoked. Click "Connect Gmail" to sign in again.'
        : 'Not connected.';
  $('#btn-connect').disabled = !g.oauthConfigured;
  $('#btn-disconnect').disabled = g.status === 'not_connected';
  $('#set-auto').checked = status.settings.auto_send;
  $('#set-cc').checked = status.settings.include_cc;
  $('#privacy-text').textContent =
    `Stored in your Cloudflare D1 database: each email's sender, subject, text, the draft and sources, and a processing log. ` +
    `Email text and drafts are deleted automatically after ${status.retentionDays} days (message IDs are kept so nothing is answered twice). ` +
    `The Gmail refresh token is stored encrypted. Email text is sent to the AI provider (${status.llmProvider}) only to classify and answer it. ` +
    `Full email bodies are not written to the logs.`;
  const info = {
    'Language model': status.llmProvider,
    Embeddings: `${status.embeddingsProvider} (${status.embeddingModel})`,
    'KB documents': status.documents,
    'Emails by status': Object.entries(status.counts).map(([k, v]) => `${k}: ${v}`).join(', ') || 'none',
  };
  $('#system-info').replaceChildren(...Object.entries(info).flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, String(v))]));
}

$('#set-auto').addEventListener('change', (ev) => {
  $('#auto-send').checked = ev.target.checked;
  $('#auto-send').dispatchEvent(new Event('change'));
});
$('#set-cc').addEventListener('change', (ev) =>
  run(null, async () => {
    await api('/api/settings', { method: 'POST', body: JSON.stringify({ include_cc: ev.target.checked }) });
    toast(ev.target.checked ? 'Replies will include original To/CC recipients' : 'Replies go to the sender only');
    await loadStatus();
  }),
);
$('#btn-connect').addEventListener('click', (ev) =>
  run(ev.target, async () => {
    const { url } = await api('/api/gmail/connect', { method: 'POST' });
    window.location.href = url;
  }),
);
$('#btn-disconnect').addEventListener('click', (ev) => {
  if (!confirm('Disconnect Gmail? Access is revoked at Google, the stored token is deleted and auto-send is switched off.')) return;
  run(ev.target, async () => {
    const r = await api('/api/gmail/disconnect', { method: 'POST' });
    toast(r.revoked ? 'Gmail disconnected and access revoked' : 'Gmail disconnected (also remove access at myaccount.google.com/permissions)');
    await loadStatus();
    renderSettings();
  });
});
$('#btn-delete-mail').addEventListener('click', (ev) => {
  if (!confirm('Permanently delete ALL stored emails, drafts and processing logs? This cannot be undone. (Your Gmail mailbox is not touched.)')) return;
  run(ev.target, async () => {
    await api('/api/emails', { method: 'DELETE' });
    selectedId = null;
    $('#detail').replaceChildren(h('div', { class: 'empty center' }, 'All email data deleted.'));
    toast('All stored email data deleted');
    await loadStatus();
    await loadList();
    renderSettings();
  });
});

// ---------- start ----------
async function init() {
  const params = new URLSearchParams(location.search);
  if (params.get('gmail')) {
    banner(params.get('message') || '', params.get('gmail') === 'connected' ? 'ok' : 'err');
    history.replaceState(null, '', '/');
  }
  await run(null, async () => {
    await loadStatus();
    await loadList();
  });
}
init();
setInterval(() => {
  if (!document.hidden && !$('#tab-inbox').hidden) loadList().catch(() => {});
}, 60000);
