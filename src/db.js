// Small database helpers.

export async function getSetting(db, key) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}

export async function setSetting(db, key, value) {
  await db
    .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, String(value))
    .run();
}

export async function deleteSettings(db, keys) {
  await db.batch(keys.map((k) => db.prepare('DELETE FROM settings WHERE key = ?').bind(k)));
}

/** Record what happened to an email. Details are short notes, never full email bodies. */
export async function logEvent(db, emailId, event, detail = null) {
  await db
    .prepare('INSERT INTO email_events (email_id, event, detail) VALUES (?, ?, ?)')
    .bind(emailId, event, detail ? String(detail).slice(0, 500) : null)
    .run();
}

/** Delete bodies/drafts of old emails, keeping only the IDs needed for duplicate protection. */
export async function applyRetention(db, days) {
  const n = Number(days);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const res = await db
    .prepare(
      `UPDATE emails SET body = NULL, question = NULL, draft = NULL, sources_json = NULL, subject = '(deleted after retention period)'
       WHERE body IS NOT NULL AND created_at < datetime('now', ?)`,
    )
    .bind(`-${Math.floor(n)} days`)
    .run();
  return res.meta.changes || 0;
}
