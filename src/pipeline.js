// The RAG answer workflow for one email:
// skip checks -> new-text extraction -> classify -> retrieve -> answer -> grounding checks -> draft.

import { extractNewText } from './text.js';
import { classifyEmail, answerQuestion, LlmError, PROMPT_CANARY, NOT_FOUND_MARKER } from './llm.js';
import { searchKnowledgeBase } from './rag/kb.js';
import { logEvent, getSetting } from './db.js';

export const OFF_TOPIC_REPLY =
  'Thanks for your message. This inbox can answer questions about Cristiano Ronaldo only. Please feel free to ask me about him.';

export const NOT_FOUND_REPLY =
  "Thanks for your question. I couldn't find that information in my current knowledge base about Cristiano Ronaldo, so I'd rather not guess. Feel free to ask me something else about him.";

/** Sent (when Auto-send is on) instead of leaving the sender waiting when no answer passed the checks. */
export const APOLOGY_REPLY =
  "Sorry, I couldn't find a reliable answer to your question this time, and I'd rather not guess. Please feel free to rephrase it or ask me something else about Cristiano Ronaldo.";

const MIN_CONFIDENCE = 0.6;
const MAX_QUESTION_CHARS = 8000;

/** Process one stored email (status "received"). Returns the updated row. */
export async function processEmail(db, env, emailId) {
  const email = await db.prepare('SELECT * FROM emails WHERE id = ?').bind(emailId).first();
  if (!email) throw new Error('Email not found');
  if (!['received', 'needs_review', 'drafted', 'error'].includes(email.status)) return email;

  const update = async (fields) => {
    const keys = Object.keys(fields);
    await db
      .prepare(`UPDATE emails SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`)
      .bind(...keys.map((k) => fields[k]), emailId)
      .run();
  };
  const review = async (reason, extra = {}) => {
    await update({ status: 'needs_review', review_reason: reason, ...extra });
    await logEvent(db, emailId, 'needs_review', reason);
  };

  // 1. Only the sender's new text, without quoted history
  const question = extractNewText(email.body);
  await update({ question, review_reason: null });
  if (!question) { await review('No new text found in the email'); return reload(db, emailId); }
  if (question.length > MAX_QUESTION_CHARS) { await review('Email is too long to answer automatically'); return reload(db, emailId); }

  // Earlier on-topic messages in the same thread help with follow-ups like "when did he join them?"
  let threadContext = '';
  if (email.gmail_thread_id) {
    const { results } = await db
      .prepare(
        "SELECT question FROM emails WHERE gmail_thread_id = ? AND id < ? AND topic = 'on_topic' ORDER BY id DESC LIMIT 2",
      )
      .bind(email.gmail_thread_id, emailId)
      .all();
    threadContext = results.map((r) => (r.question || '').slice(0, 500)).join('\n---\n');
  }

  // 2. Classify
  let cls;
  try {
    cls = await classifyEmail(env, { subject: email.subject, text: question, threadContext });
  } catch (err) {
    { await review(`Could not classify: ${safeMessage(err)}`); return reload(db, emailId); }
  }
  const topic = cls.about_ronaldo ? 'on_topic' : 'off_topic';
  await update({ status: 'classified', topic, classifier_note: `${cls.note}, confidence ${cls.confidence}` });
  await logEvent(db, emailId, 'classified', `${topic} (confidence ${cls.confidence}, ${cls.note})`);

  // 3a. Off topic -> fixed polite refusal
  if (!cls.about_ronaldo) {
    await update({ status: 'drafted', draft: OFF_TOPIC_REPLY, answer_kind: 'off_topic', sources_json: '[]' });
    await logEvent(db, emailId, 'drafted', 'Off-topic refusal');
    if (cls.confidence < MIN_CONFIDENCE) await review(`Classifier unsure (confidence ${cls.confidence})`);
    return reload(db, emailId);
  }

  // 3b. On topic -> retrieve
  const searchText = cls.question && cls.question.length > 5 ? `${cls.question}\n${question}` : question;
  let sources;
  try {
    sources = await searchKnowledgeBase(db, env, searchText.slice(0, 2000), { k: 4 });
  } catch (err) {
    { await review(`Knowledge base search failed: ${safeMessage(err)}`); return reload(db, emailId); }
  }
  const minScore = (env.EMBEDDINGS_PROVIDER || 'workers-ai') === 'mock' ? 0.05 : 0.3;
  const relevant = sources.filter((s) => s.score >= minScore);

  // 4. Answer from sources only
  let answer;
  try {
    // Send the sender's own words; the classifier's one-line summary helps with follow-ups ("when did he join?").
    const q = cls.question && !question.replace(/\s+/g, ' ').includes(cls.question) ?`${question}\n\n(In short: ${cls.question})` : question;
    answer = await answerQuestion(env, { question: q, sources: relevant });
  } catch (err) {
    await update({ sources_json: JSON.stringify(sourcesForUi(sources, [])) });
    { await review(`Could not draft an answer: ${safeMessage(err)}`); return reload(db, emailId); }
  }

  if (answer.notFound) {
    await update({
      status: 'drafted',
      answer_kind: 'not_found',
      draft: composeReply(email, NOT_FOUND_REPLY, []),
      sources_json: JSON.stringify(sourcesForUi(sources, [])),
    });
    await logEvent(db, emailId, 'drafted', 'Not in knowledge base');
  } else {
    const cited = citedNumbers(answer.text).filter((n) => n >= 1 && n <= relevant.length);
    // Keep the model's numbering so "[3]" in the answer matches "[3]" in the source list.
    const usedSources = cited.sort((a, b) => a - b).map((n) => ({ ...relevant[n - 1], n }));
    await update({
      status: 'drafted',
      answer_kind: 'answer',
      draft: composeReply(email, answer.text, usedSources),
      sources_json: JSON.stringify(sourcesForUi(sources, usedSources)),
    });
    await logEvent(db, emailId, 'drafted', `Answer citing ${usedSources.length} source(s)`);

    // 5. Grounding checks: anything suspicious goes to a person instead of being sent
    const problem = groundingProblem(answer.text, relevant, cited);
    if (problem) await review(problem);
  }
  if (cls.confidence < MIN_CONFIDENCE) await review(`Classifier unsure (confidence ${cls.confidence})`);
  return reload(db, emailId);
}

/** Checks that catch the most common ways an answer can go wrong. Returns a reason or null. */
export function groundingProblem(answerText, sources, cited) {
  if (answerText.includes(PROMPT_CANARY)) return 'Draft appears to leak internal instructions';
  if (answerText.includes(NOT_FOUND_MARKER)) return 'Draft contains an internal marker';
  if (!cited.length) return 'Answer does not cite any source';
  const sourceText = sources
    .map((s) => `${s.text} ${s.published_at || ''}`)
    .join(' ')
    .replace(/,(?=\d{3})/g, '');
  const numbers =
    answerText
      .replace(/\[\d+\]/g, '') // citation markers
      .replace(/\bCR7\b/gi, '')
      .replace(/,(?=\d{3})/g, '') // 1,000 -> 1000
      .match(/\d+(\.\d+)?/g) || [];
  const derived = derivedYearSpans(sourceText);
  const missing = numbers.filter((n) => !sourceText.includes(n) && !derived.has(n));
  if (missing.length) return `Answer contains numbers not found in the sources: ${[...new Set(missing)].join(', ')}`;
  return null;
}

/**
 * Ages and spans of years the model may calculate from years in the sources, e.g. born 1985 and
 * "as of 2026" -> 41 (or 40 before the birthday). Reference years are the current year and every
 * year mentioned in the sources (which include each document's "as of" date).
 */
export function derivedYearSpans(sourceText, now = new Date()) {
  const years = [...new Set((sourceText.match(/\b(19|20)\d{2}\b/g) || []).map(Number))];
  const refs = new Set([now.getUTCFullYear(), ...years]);
  const out = new Set();
  for (const y of years) {
    for (const r of refs) {
      for (const d of [r - y, r - y - 1]) if (d > 0 && d <= 120) out.add(String(d));
    }
  }
  return out;
}

export function citedNumbers(text) {
  return [...new Set([...String(text).matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])))];
}

/** Build the email text: greeting, answer, source list with dates, sign-off. */
export function composeReply(email, body, usedSources) {
  const first = (email.from_name || '').trim().split(/\s+/)[0];
  const greeting = first && /^[\p{L}'-]{2,30}$/u.test(first) ? `Hi ${first},` : 'Hi,';
  let text = `${greeting}\n\n${body}`;
  if (usedSources.length) {
    text += '\n\nSources:\n';
    // Several chunks of the same document become one line: "[2][3] Title ..."
    const groups = new Map();
    usedSources.forEach((s, i) => {
      const key = s.document_id ?? s.title;
      if (!groups.has(key)) groups.set(key, { s, nums: [] });
      groups.get(key).nums.push(s.n ?? i + 1);
    });
    text += [...groups.values()]
      .map(({ s, nums }) => `${nums.map((n) => `[${n}]`).join('')} ${s.title}${s.published_at ? ` (as of ${s.published_at})` : ''}${s.url ? ` - ${s.url}` : ''}`)
      .join('\n');
    text += '\n\nFacts such as current club, totals and records can change. Please check the dates above.';
  }
  text += '\n\nBest regards,\nCristiano Ronaldo Q&A Assistant';
  return text;
}

function sourcesForUi(all, used) {
  const usedIds = new Set(used.map((s) => s.chunk_id));
  return all.map((s) => ({
    chunk_id: s.chunk_id,
    document_id: s.document_id,
    title: s.title,
    url: s.url,
    published_at: s.published_at,
    score: s.score,
    used: usedIds.has(s.chunk_id),
    excerpt: s.text.slice(0, 700),
  }));
}

function safeMessage(err) {
  if (err instanceof LlmError) return err.message;
  return (err && err.message ? err.message : String(err)).slice(0, 200);
}

function reload(db, id) {
  return db.prepare('SELECT * FROM emails WHERE id = ?').bind(id).first();
}

export async function autoSendEnabled(db) {
  return (await getSetting(db, 'auto_send')) === 'true';
}
