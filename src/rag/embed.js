// Embedding providers. Swap with the EMBEDDINGS_PROVIDER setting:
//   workers-ai : Cloudflare Workers AI (free daily allocation), real semantic embeddings
//   mock       : offline word-hashing vectors, no account needed (demo/testing only)

import { bytesToBase64, base64ToBytes } from '../text.js';

const MOCK_DIMS = 512;

const STOPWORDS = new Set(
  ('a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its ' +
    'me my of on or our she so than that the their them then there these they this to was we were what when where which ' +
    'who whom why will with would you your about tell please know any some much many get got also just like hi hello dear ' +
    'thanks thank regards').split(' '),
);

/** Lowercase words with a very light stemmer. Used by the mock embedder and keyword checks. */
export function tokenize(text) {
  return (String(text || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]+/g) || [])
    .filter((w) => !STOPWORDS.has(w))
    .map(stem);
}

function stem(w) {
  if (w.length > 5 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 4 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Every document in this knowledge base is about him, so his name carries no signal.
const MOCK_IGNORE = new Set(['cristiano', 'ronaldo', 'cr7']);

function mockEmbed(text) {
  const counts = new Map();
  for (const t of tokenize(text)) if (!MOCK_IGNORE.has(t)) counts.set(t, (counts.get(t) || 0) + 1);
  const v = new Float32Array(MOCK_DIMS);
  for (const [t, c] of counts) v[hash(t) % MOCK_DIMS] += 1 + Math.log(c); // damp repeated words
  return normalize(v);
}

function normalize(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

export function embeddingModelName(env) {
  return (env.EMBEDDINGS_PROVIDER || 'workers-ai') === 'mock'
    ? `mock-hash-${MOCK_DIMS}-v2`
    : env.WORKERS_AI_EMBEDDING_MODEL || '@cf/baai/bge-base-en-v1.5';
}

/** Embed a list of texts. Returns Float32Array[] (unit length). */
export async function embedTexts(env, texts) {
  const provider = env.EMBEDDINGS_PROVIDER || 'workers-ai';
  if (provider === 'mock') return texts.map(mockEmbed);
  if (provider !== 'workers-ai') throw new Error(`Unknown EMBEDDINGS_PROVIDER "${provider}"`);
  if (!env.AI) throw new Error('Workers AI binding "AI" is missing (check wrangler.jsonc)');

  const model = embeddingModelName(env);
  const out = [];
  for (let i = 0; i < texts.length; i += 50) {
    const batch = texts.slice(i, i + 50);
    const res = await env.AI.run(model, { text: batch });
    if (!res?.data || res.data.length !== batch.length) throw new Error('Embedding service returned an unexpected result');
    for (const row of res.data) out.push(normalize(Float32Array.from(row)));
  }
  return out;
}

export function vectorToBase64(v) {
  return bytesToBase64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
}

export function base64ToVector(b64) {
  const bytes = base64ToBytes(b64);
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

export function dot(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}
