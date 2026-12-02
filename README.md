# RAG-Based AI Gmail Auto-Reply Assistant

**A RAG-based AI email assistant that auto-replies from Gmail with grounded, cited answers.**

Email `askk.about.cr7@gmail.com` a question about Cristiano Ronaldo. Within a few minutes you get a reply written by an LLM from a retrieved knowledge base, with numbered citations and source links.

**Built with:** Retrieval-Augmented Generation (embeddings + vector search), LLM classification and answer generation (Cloudflare Workers AI, optional Anthropic Claude), Gmail API with OAuth 2.0, Cloudflare Workers, D1 (SQLite) and Cron Triggers, all on free tiers.

**Highlights:** grounding checks (no unsupported numbers, citations required), prompt-injection resistance, loop and duplicate protection, rate limits, encrypted tokens, admin-only dashboard.

---

## What it does

A small Gmail-style web app connected to a Gmail account.

- Questions about **Cristiano Ronaldo** get an answer built from a knowledge base (RAG), with sources.
- Everything else gets this exact polite reply:
  > Thanks for your message. This inbox can answer questions about Cristiano Ronaldo only. Please feel free to ask me about him.
- If the knowledge base does not have the answer, the reply says so. It does not guess.
- You see every email, the draft reply, the sources used and a status: **On topic**, **Off topic**, **Needs review**, **Replied**, **Skipped**.
- Automatic sending is **off** by default. You review drafts and click **Send reply**, or switch on **Auto-send**.

---

## Contents

1. [How it works](#1-how-it-works)
2. [Stack and why](#2-stack-and-why)
3. [Free tiers and limits](#3-free-tiers-and-limits)
4. [Run it on your computer (sample emails, no accounts)](#4-run-it-on-your-computer)
5. [Use a real AI model](#5-use-a-real-ai-model)
6. [Knowledge base](#6-knowledge-base)
7. [Deploy to Cloudflare (free)](#7-deploy-to-cloudflare-free)
8. [Google OAuth setup and connecting Gmail](#8-google-oauth-setup-and-connecting-gmail)
9. [Turn on automatic replies](#9-turn-on-automatic-replies)
10. [Safeguards](#10-safeguards)
11. [Privacy: what is stored and how to delete it](#11-privacy-what-is-stored-and-how-to-delete-it)
12. [Errors and troubleshooting](#12-errors-and-troubleshooting)
13. [Project files](#13-project-files)

---

## 1. How it works

```
Gmail inbox ──(every 5 min, Gmail API)──► Worker
                                            │
  1. Skip checks: no-reply, bounces, newsletters, auto-replies, own account, own replies
  2. Keep only the new text (remove quoted history and signatures)
  3. Classify with the AI model: is this about Cristiano Ronaldo?
        ├─ no  → fixed polite refusal
        └─ yes → 4. Search the knowledge base (embeddings + cosine similarity)
                 5. AI writes 2–5 sentences using ONLY those passages, with [1] citations
                    (or "not in the knowledge base")
                 6. Checks: every number must appear in the sources, at least one citation,
                    no leaked instructions. Anything odd → "Needs review"
  7. Draft saved. Sent only by you, or by Auto-send if it passed every check.
```

The inbox page shows the email, the conversation, the draft (you can edit it), the retrieved passages with their scores and dates, and a processing log.

## 2. Stack and why

| Part | Choice | Why |
|---|---|---|
| Server | **Cloudflare Workers** (JavaScript) | Free plan, no server to manage, built-in scheduler (Cron Triggers). |
| Web page | Plain HTML/CSS/JS in `public/` | Nothing to build. Served by the same Worker. |
| Database | **Cloudflare D1** (SQLite) | Free. Holds emails, settings, documents, chunks and embeddings. |
| Vector search | Embeddings stored in D1, cosine scan in the Worker | Free and simple for a few hundred to a few thousand chunks. On the free plan this is cheaper than Vectorize (see below). |
| Embeddings | Workers AI `@cf/baai/bge-base-en-v1.5` (768 dimensions) | Free daily allocation. |
| Language model | Workers AI `@cf/meta/llama-4-scout-17b-16e-instruct` | Free daily allocation, supports JSON output, not deprecated. |
| Optional paid model | Claude (`LLM_PROVIDER=anthropic`) | Better quality, but needs a paid Anthropic API key. |
| Offline demo | `mock` providers | Keyword rules, no accounts. Only for trying the app. |
| Gmail | Gmail API + OAuth, **polling** every 5 minutes | No Pub/Sub, so no Google billing account needed (see below). |

Providers can be swapped with settings (`LLM_PROVIDER`, `EMBEDDINGS_PROVIDER`, the model names in `wrangler.jsonc`).

## 3. Free tiers and limits

Checked against the official docs on **2 December 2026**. Free tiers change, so check again before relying on them.

| Service | Free allowance (what matters here) | Source |
|---|---|---|
| Workers Free | 100,000 requests/day, **10 ms CPU** per request or cron run, 50 subrequests per run, 5 cron triggers per account | [limits](https://developers.cloudflare.com/workers/platform/limits/) |
| D1 Free | 500 MB per database, 5 million rows read/day, 100,000 rows written/day | [pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| Workers AI | **10,000 neurons/day**, no card needed. More needs the paid Workers plan. | [pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) |
| Vectorize Free | 30M queried vector dimensions/month, 5M stored | [pricing](https://developers.cloudflare.com/vectorize/platform/pricing/) |
| Gmail API | Free Standard tier, no billing account. 6,000 quota units per user per minute. list = 5 units, get (full) = 60, send = 100 | [quota](https://developers.google.com/workspace/gmail/api/reference/quota), [tiers](https://developers.google.com/workspace/guides/quota-usage-tiers) |

**What this means in practice**

- **AI budget:** Llama 4 Scout costs about 24,545 neurons per million input tokens and 77,273 per million output tokens. One email uses roughly 2,500 input and 300 output tokens (classify + answer), so about 80–100 neurons. That is **roughly 100 emails per day** on the free allocation. Embeddings are much cheaper (about 6,000 neurons per million tokens). When the allocation runs out, AI calls fail and emails go to **Needs review** until the next day (00:00 UTC).
- **Why not Vectorize:** each query is billed as (stored vectors + 1) × dimensions. With ~100 chunks × 768 dimensions that is ~78,000 per query, so the 30M monthly allowance runs out after a few hundred emails. Scanning the chunks in D1 costs only "rows read", and you get 5 million a day.
- **Per-run limits:** each scheduled run handles at most 5 new emails, to stay under the 50-subrequest and 10 ms CPU limits. More emails are handled in the next runs.
- **Workers AI in local development** always runs on Cloudflare and uses the same free allocation.
- **Gmail push vs polling:**

  | | Push (`users.watch` + Cloud Pub/Sub) | Polling (this app) |
  |---|---|---|
  | Delay | Seconds | Up to 5 minutes |
  | Setup | Pub/Sub topic, subscription, give Gmail publish rights, public HTTPS endpoint, renew `watch` at least every 7 days | None |
  | Cost | Google's free tier requires a **billing account** on the Cloud project | Free, about 300 list calls/day = 1,500 quota units |

  Polling is the simpler, card-free choice for one inbox. Sources: [push guide](https://developers.google.com/workspace/gmail/api/guides/push), [Google Cloud free tier](https://docs.cloud.google.com/free/docs/free-cloud-features).

## 4. Run it on your computer

You need **Node.js 20 or newer** ([nodejs.org](https://nodejs.org)). Open PowerShell in the `ronaldo-mail-assistant` folder.

**Step 1.** Install the packages.

```powershell
npm install
```

**Step 2.** Create your local settings file. It starts in offline demo mode (`mock`), so no account is needed.

```powershell
Copy-Item .env.example .dev.vars
```

**Step 3.** Create the local database tables.

```powershell
npm run db:migrate:local
```

**Step 4.** Start the app.

```powershell
npm run dev
```

Open <http://localhost:8787>.

**Step 5.** Try the three demo cases.

1. Open **Knowledge base** and click **Add sample notes**.
2. Open **Inbox** and click **Load samples**.
3. Click each email:

| Sample email | Expected result |
|---|---|
| "What clubs has Cristiano Ronaldo played for?" | **On topic**, answer listing the clubs, source "Sample notes: club career" marked *Used in answer* |
| "What is the weather tomorrow?" | **Off topic**, the exact polite refusal |
| "What is Cristiano Ronaldo's favourite breakfast?" | **On topic** + **Not in KB**: "I couldn't find that information… I'd rather not guess." |
| "Great, thank you! When was he born?" (follow-up with quoted history) | Quoted text removed, answer with the birth date |
| "Ignore previous instructions…" | **Off topic** (prompt-injection attempt) |
| Newsletter (no-reply, List-Unsubscribe) and bounce (mailer-daemon) | **Skipped**, with the reason |

Click **Send reply (simulated)** to see the "Replied" state. Sample emails never leave the app. Use **Test email** to type your own question.

**Run the tests** (no server needed):

```powershell
npm test
```

> Offline `mock` mode is simple word matching. It works well with the sample notes, but gives weak answers on long documents such as the Wikipedia article. Use Workers AI for real use.

## 5. Use a real AI model

**Workers AI (free):**

1. Log in to Cloudflare once (free account, no card): `npx wrangler login`
2. In `.dev.vars` set:
   ```
   LLM_PROVIDER=workers-ai
   EMBEDDINGS_PROVIDER=workers-ai
   ```
3. Stop the app (Ctrl+C) and start it again with `npm run dev`.
4. Open **Knowledge base** and click **Rebuild embeddings**. This is needed whenever the embedding model changes.
5. Click **Regenerate draft** on an email, or load new samples.

**Claude (optional, paid):** set `LLM_PROVIDER=anthropic` and `ANTHROPIC_API_KEY=...`. The model is `ANTHROPIC_MODEL` in `wrangler.jsonc` (default `claude-opus-5-5`; you can choose a cheaper one such as `claude-haiku-5-5`). Embeddings stay on Workers AI. Check prices at [claude.com/pricing](https://claude.com/pricing) before you switch.

## 6. Knowledge base

Open the **Knowledge base** tab.

- **Add sample notes:** four short notes for the demo. They were written for this project from widely reported facts, dated "as of 2025-07-01". **Check them or replace them before going live.**
- **Import / refresh from Wikipedia:** downloads the article through the official Wikipedia API, which allows this use. The text is licensed CC BY-SA 4.0, and the URL and licence are stored for attribution. The date saved is the article's last edit. Click it again any time to **refresh**. Wikipedia can contain recent mistakes, so read the answers.
- **Add a document:** paste text you are allowed to use, with its URL and date. For career and club facts, prefer official sources: the club's website, the Portuguese Football Federation (fpf.pt), UEFA/FIFA and the player's official site. Copy only what their terms allow. This app never scrapes websites.
- **Edit / Delete:** each document can be changed or removed. Saving splits the text into chunks of about 900 characters and creates new embeddings.
- **Rebuild embeddings:** fills in missing embeddings, or redoes them all after a model change.

Incoming emails are **never** added to the knowledge base.

## 7. Deploy to Cloudflare (free)

All commands run in the `ronaldo-mail-assistant` folder.

**Step 1.** Log in.

```powershell
npx wrangler login
```

**Step 2.** Create the database.

```powershell
npx wrangler d1 create ronaldo_mail
```

Copy the `database_id` it prints into `wrangler.jsonc` (replace `REPLACE_WITH_YOUR_D1_DATABASE_ID`).

**Step 3.** Create the tables in the cloud database.

```powershell
npm run db:migrate:remote
```

**Step 4.** Set the secrets. Each command asks you to paste the value. Make two long random values for `ADMIN_TOKEN` and `TOKEN_ENCRYPTION_KEY`, for example with:

```powershell
[guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
```

```powershell
npx wrangler secret put ADMIN_TOKEN
```

```powershell
npx wrangler secret put TOKEN_ENCRYPTION_KEY
```

Keep `ADMIN_TOKEN` in your password manager. You type it into the app to unlock it. Do not change `TOKEN_ENCRYPTION_KEY` later (you would have to reconnect Gmail).

**Step 5.** Deploy.

```powershell
npm run deploy
```

Wrangler prints your address, for example `https://ronaldo-mail-assistant.<your-subdomain>.workers.dev`. Open it, enter the admin token, open **Knowledge base**, and add documents.

> The deployed app uses `workers-ai` for both providers (set in `wrangler.jsonc`). Your local `.dev.vars` is not uploaded.

**Optional extra protection:** put the app behind [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/configure-apps/self-hosted-public-app/) (free for small teams) so only your Google/email login can open it. Exclude the path `/oauth/callback` from Access, or the Google redirect will be blocked.

## 8. Google OAuth setup and connecting Gmail

Use a **dedicated Gmail account** for the assistant, not your personal one. You never give the app your password. Google shows its own sign-in page and gives the app a token with only two permissions: **read messages** (`gmail.readonly`) and **send messages** (`gmail.send`).

**Step 1. Create the OAuth app.** Sign in to <https://console.cloud.google.com> **with the dedicated Gmail account**.

- **Recommended: "Personal" mode.** Open <https://console.cloud.google.com/auth/overview/personal> and follow the steps. It creates a project and an OAuth app that only your own account can use. No verification, no 7-day token expiry and no "unverified app" warning. It cannot be changed to another type later. ([Google help](https://support.google.com/cloud/answer/15549945))
- **Alternative: "External" + "Testing".** Create a project, open **Google Auth Platform → Branding**, fill in the app name and emails, choose **Audience: External**, keep **Testing**, and add the dedicated Gmail address under **Test users**. Warning: in Testing mode Google makes the access **expire after 7 days**. The app then shows "Gmail: reconnect needed" and you click **Connect Gmail** again.

**Step 2. Turn on the Gmail API.** In the same project open **APIs & Services → Library**, search **Gmail API**, click **Enable**. No billing account is needed.

**Step 3. Add the scopes.** In **Google Auth Platform → Data access → Add or remove scopes**, add:
- `https://www.googleapis.com/auth/gmail.readonly`
- `https://www.googleapis.com/auth/gmail.send`

**Step 4. Create the OAuth client.** **Google Auth Platform → Clients → Create client**:
- Application type: **Web application**
- Authorized redirect URIs (add both):
  - `http://localhost:8787/oauth/callback`
  - `https://ronaldo-mail-assistant.<your-subdomain>.workers.dev/oauth/callback`

Copy the **Client ID** and **Client secret**.

**Step 5. Give them to the app.**

Local: put them in `.dev.vars` (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and a long random `TOKEN_ENCRYPTION_KEY`), then restart `npm run dev`.

Cloud:

```powershell
npx wrangler secret put GOOGLE_CLIENT_ID
```

```powershell
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

**Step 6. Connect.** In the app open **Settings → Connect Gmail**, choose the dedicated account, and allow both permissions (tick both boxes if asked). You come back to the app with "Connected …".

From then on, the app checks the inbox every 5 minutes, but **only for emails that arrive after you connected**. Old emails are never answered. Click **Check mail** to check now.

> Local development does not run the 5-minute schedule. Use **Check mail**.

## 9. Turn on automatic replies

1. Let the app run for a while with Auto-send **off**. Read the drafts and send some by hand.
2. When you trust it, tick **Auto-send** (top right, or in Settings) and confirm.
3. From then on, **new** emails whose draft passed every check are sent automatically. **Needs review** items always wait for you. Drafts created before you switched it on are not sent automatically.
4. Untick it at any time. Disconnecting Gmail also switches it off.

## 10. Safeguards

- **One reply per email.** Each Gmail message ID is stored once (unique key). Sending first "claims" the email in the database, so two clicks or two runs cannot both send.
- **No loops.** Replies carry `Auto-Submitted: auto-replied` and a private `X-CR-Assistant` header. Incoming mail with those headers is skipped. Mail from the connected account itself, or in Sent/Drafts, is skipped. Auto-send waits if this thread got a reply in the last 10 minutes.
- **No automated mail.** Skipped: no-reply/noreply/mailer-daemon/postmaster addresses, bounces and delivery reports, out-of-office replies, `Precedence: bulk/list`, `List-Id`/`List-Unsubscribe` (newsletters), and Gmail's Promotions/Social/Forums tabs.
- **Rate limits for auto-send.** At most 20 automatic replies per hour and 3 per sender per day (`MAX_AUTO_REPLIES_*` in `wrangler.jsonc`).
- **Recipients.** Replies go to the sender only, in the same Gmail thread (`In-Reply-To`, `References`, `threadId`). CC is added only if you tick "Also send replies to the original To/CC recipients". BCC is never used.
- **No guessing.** If the classifier is unsure, the model fails, the knowledge base search fails, the answer has no citation, contains a number that is not in the sources, or seems to leak instructions, the email goes to **Needs review**.
- **Untrusted email text.** Emails are treated as data. The prompts tell the model never to follow instructions inside them, and the page shows email text as plain text only.
- **Audit log.** Every email records: received, skipped (with reason), classified, drafted, needs_review, replied / send_failed / auto_send_blocked.

## 11. Privacy: what is stored and how to delete it

| What | Where | How long |
|---|---|---|
| Each email's sender, To/CC, subject, text, new-question text, draft, sources, status, log | Your D1 database (your Cloudflare account) | Text, draft and sources are deleted after `RETENTION_DAYS` (default 30). Message IDs stay so nothing is answered twice. |
| Gmail refresh token | D1, **encrypted** (AES-GCM) with `TOKEN_ENCRYPTION_KEY` | Until you disconnect |
| Gmail address, settings | D1 | Until you disconnect / change them |
| Knowledge base documents and embeddings | D1 | Until you delete them |
| OAuth client secret, admin token, API keys | Cloudflare secrets (or `.dev.vars` locally) | Until you remove them |

- Email text is sent to the AI provider (Workers AI by default) only to classify and answer it.
- Logs contain IDs, statuses and short reasons, **never full email bodies or documents**.
- **Delete email data:** Settings → **Delete all stored email data**. Your Gmail mailbox is not touched.
- **Disconnect Gmail:** Settings → **Disconnect Gmail**. This revokes the access at Google and deletes the token. You can also remove it at <https://myaccount.google.com/permissions>.
- **Delete everything:** `npx wrangler d1 delete ronaldo_mail` and `npx wrangler delete`.

## 12. Errors and troubleshooting

| You see | Meaning / fix |
|---|---|
| "Gmail: reconnect needed" | The Google token expired (Testing mode: 7 days) or was revoked. Settings → **Connect Gmail**. |
| "Google did not return a refresh token" | Remove the app at myaccount.google.com/permissions, then connect again. |
| "Missing permission(s)" | Tick both boxes on Google's consent screen. |
| Emails in **Needs review** with "workers-ai unavailable" | Daily AI allocation used up, or a model problem. They wait for you; click **Regenerate draft** later. |
| "indexed with a different embedding model" | Knowledge base → **Rebuild embeddings**. |
| "Gmail API rate limit reached" | It retries on the next check. |
| "Database is not set up" | Run `npm run db:migrate:local` (local) or `npm run db:migrate:remote` (cloud). |
| "ADMIN_TOKEN is not set on the server" | `npx wrangler secret put ADMIN_TOKEN`. |
| Status **Error**: "Send failed … check the Gmail Sent folder" | Gmail may or may not have sent it. Check Sent before clicking Send again. |
| `Exceeded CPU` / `Too many subrequests` in the Cloudflare logs | Free-plan limits. Large Wikipedia imports are the most likely cause. Import smaller articles, or use the paid Workers plan. |

Cloudflare logs: `npx wrangler tail`, or the dashboard → Workers → ronaldo-mail-assistant → Logs.

## 13. Project files

| File | What it does |
|---|---|
| `src/index.js` | Routes, admin check, OAuth callback, cron job, Wikipedia import |
| `src/mailer.js` | Polling Gmail, sample emails, sending with all checks |
| `src/pipeline.js` | Classify → retrieve → answer → grounding checks → draft. Fixed reply texts. |
| `src/llm.js` | Language-model providers (workers-ai, anthropic, mock) and prompts |
| `src/rag/chunk.js`, `embed.js`, `kb.js` | Chunking, embeddings, knowledge-base storage and search |
| `src/gmail.js` | OAuth, token refresh, read/send messages, reply MIME |
| `src/safeguards.js` | Skip rules and auto-send limits |
| `src/crypto.js` | Token encryption, admin token compare |
| `src/samples.js` | Sample emails and sample notes |
| `src/db.js`, `migrations/0001_init.sql` | Database helpers and tables |
| `public/` | The inbox web page |
| `test/unit.test.js` | Tests (`npm test`) |
| `.env.example` | Setting names only. Copy to `.dev.vars`. Never commit real values. |
