// Knowledge base: add / update / remove documents, (re)build embeddings, and search.
// Vectors are stored in D1 next to the text and searched with a simple cosine scan.
// For a few hundred or a few thousand chunks this is fast, free and has no extra service.

import { chunkText } from './chunk.js';
import { embedTexts, embeddingModelName, vectorToBase64, base64ToVector, dot } from './embed.js';

export async function listDocuments(db) {
  const { results } = await db
    .prepare(
      `SELECT d.id, d.title, d.url, d.published_at, d.source_type, d.license, d.updated_at,
              length(d.text) AS chars, COUNT(c.id) AS chunks,
              SUM(CASE WHEN c.embedding IS NULL THEN 1 ELSE 0 END) AS missing_embeddings,
              MAX(c.embedding_model) AS embedding_model
       FROM documents d LEFT JOIN chunks c ON c.document_id = d.id
       GROUP BY d.id ORDER BY d.id`,
    )
    .all();
  return results;
}

export async function getDocument(db, id) {
  return db.prepare('SELECT * FROM documents WHERE id = ?').bind(id).first();
}

function validateDoc(doc) {
  const title = String(doc.title || '').trim();
  const text = String(doc.text || '').trim();
  if (!title) throw new UserError('A title is required');
  if (text.length < 40) throw new UserError('The document text is too short (at least 40 characters)');
  if (text.length > 400_000) throw new UserError('The document text is too long (max 400,000 characters)');
  const url = String(doc.url || '').trim();
  if (url && !/^https?:\/\//i.test(url)) throw new UserError('The URL must start with http:// or https://');
  const published = String(doc.published_at || '').trim();
  return {
    title: title.slice(0, 300),
    text,
    url: url || null,
    published_at: published || null,
    source_type: doc.source_type || 'manual',
    license: doc.license ? String(doc.license).slice(0, 200) : null,
  };
}

export class UserError extends Error {}

/** Insert or update a document, then re-chunk and re-embed it. */
export async function saveDocument(db, env, doc, id = null) {
  const d = validateDoc(doc);
  let docId = id;
  if (docId) {
    const res = await db
      .prepare(
        `UPDATE documents SET title=?, url=?, published_at=?, source_type=?, license=?, text=?, updated_at=datetime('now') WHERE id=?`,
      )
      .bind(d.title, d.url, d.published_at, d.source_type, d.license, d.text, docId)
      .run();
    if (!res.meta.changes) throw new UserError('Document not found');
  } else {
    const row = await db
      .prepare(
        `INSERT INTO documents (title, url, published_at, source_type, license, text) VALUES (?,?,?,?,?,?) RETURNING id`,
      )
      .bind(d.title, d.url, d.published_at, d.source_type, d.license, d.text)
      .first();
    docId = row.id;
  }
  await rebuildDocumentChunks(db, env, docId, d.text);
  return docId;
}

export async function deleteDocument(db, id) {
  await db.batch([
    db.prepare('DELETE FROM chunks WHERE document_id = ?').bind(id),
    db.prepare('DELETE FROM documents WHERE id = ?').bind(id),
  ]);
}

async function rebuildDocumentChunks(db, env, docId, text) {
  const pieces = chunkText(text);
  const model = embeddingModelName(env);
  let vectors = null;
  try {
    vectors = await embedTexts(env, pieces);
  } catch (err) {
    // Keep the text even if embeddings fail; "Rebuild embeddings" can fill them in later.
    console.warn('Embedding failed for document', docId, err.message);
  }
  const stmts = [db.prepare('DELETE FROM chunks WHERE document_id = ?').bind(docId)];
  pieces.forEach((p, i) =>
    stmts.push(
      db
        .prepare('INSERT INTO chunks (document_id, idx, text, embedding, embedding_model) VALUES (?,?,?,?,?)')
        .bind(docId, i, p, vectors ? vectorToBase64(vectors[i]) : null, vectors ? model : null),
    ),
  );
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  if (!vectors) throw new UserError('Saved the text, but embeddings could not be created. Try "Rebuild embeddings" later.');
}

/** Re-embed every chunk that is missing an embedding or was made with a different model. */
export async function rebuildEmbeddings(db, env, { limit = 200 } = {}) {
  const model = embeddingModelName(env);
  const { results } = await db
    .prepare('SELECT id, text FROM chunks WHERE embedding IS NULL OR embedding_model IS NOT ? LIMIT ?')
    .bind(model, limit)
    .all();
  if (!results.length) return { updated: 0, remaining: 0 };
  const vectors = await embedTexts(env, results.map((r) => r.text));
  const stmts = results.map((r, i) =>
    db.prepare('UPDATE chunks SET embedding = ?, embedding_model = ? WHERE id = ?').bind(vectorToBase64(vectors[i]), model, r.id),
  );
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  const left = await db
    .prepare('SELECT COUNT(*) AS n FROM chunks WHERE embedding IS NULL OR embedding_model IS NOT ?')
    .bind(model)
    .first();
  return { updated: results.length, remaining: left.n };
}

/** Return the top-k chunks for a question, with their source metadata and a similarity score. */
export async function searchKnowledgeBase(db, env, question, { k = 4 } = {}) {
  const model = embeddingModelName(env);
  const [qv] = await embedTexts(env, [question]);
  const { results } = await db
    .prepare(
      `SELECT c.id, c.text, c.embedding, d.id AS document_id, d.title, d.url, d.published_at, d.source_type
       FROM chunks c JOIN documents d ON d.id = c.document_id
       WHERE c.embedding IS NOT NULL AND c.embedding_model = ?`,
    )
    .bind(model)
    .all();
  if (!results.length) {
    const any = await db.prepare('SELECT COUNT(*) AS n FROM chunks').first();
    throw new Error(
      any.n
        ? `The knowledge base was indexed with a different embedding model. Open "Knowledge base" and click "Rebuild embeddings".`
        : 'The knowledge base is empty. Add documents first.',
    );
  }
  const scored = results.map((r) => ({
    chunk_id: r.id,
    document_id: r.document_id,
    title: r.title,
    url: r.url,
    published_at: r.published_at,
    source_type: r.source_type,
    text: r.text,
    score: dot(qv, base64ToVector(r.embedding)),
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k).map((s) => ({ ...s, score: Math.round(s.score * 1000) / 1000 }));
}
