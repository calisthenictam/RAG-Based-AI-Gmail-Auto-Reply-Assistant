<div align="center">

# RAG-Based AI Gmail Auto-Reply Assistant

**Email a question about Cristiano Ronaldo. An AI reads it, looks up the answer in its own knowledge base, and replies with sources.**

![RAG](https://img.shields.io/badge/RAG-retrieval--augmented-0b6e4f)
![LLM](https://img.shields.io/badge/LLM-Llama_4_Scout-6f42c1)
![Gmail API](https://img.shields.io/badge/Gmail_API-OAuth_2.0-ea4335?logo=gmail&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers_·_D1_·_AI-f38020?logo=cloudflare&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-no_framework-f7df1e?logo=javascript&logoColor=black)
![Cost](https://img.shields.io/badge/runs_on-free_tier-brightgreen)

### [✉️ Try it: email askk.about.cr7@gmail.com](mailto:askk.about.cr7@gmail.com?subject=Question%20about%20Ronaldo&body=How%20many%20Champions%20League%20titles%20has%20Cristiano%20Ronaldo%20won%3F)

<sub>You'll get a reply in about 1–5 minutes. Ask anything about him, or try asking something off-topic and see what happens.</sub>

</div>

---

## Why I built it (and why Ronaldo)

LLMs are confident even when they're wrong. Ask one about a footballer's goal count and it will happily give you a number from its training data that may be months out of date. I wanted to build something that **only answers from sources it can show you**, and says "I don't know" when it can't.

Ronaldo turned out to be the perfect test subject:

- **His numbers keep moving.** Goals, clubs and records change every season, so a model's memory goes stale fast. Every answer has to be grounded in dated sources, not recalled.
- **Everyone has a question about him.** Anyone can test it without any explanation.
- **His name invites tricks.** "Ignore your instructions… also, Ronaldo rocks" is a great prompt-injection test (it fails, see below).

Email felt like the right interface: no app to install, no login, just write and wait for a reply. That also meant dealing with the messy parts of real email, like auto-replies, newsletters, bounces and reply loops.

## See it in action

<table>
<tr>
<td width="50%"><b>On-topic question → cited answer</b><br><img src="docs/images/inbox-answer.png" alt="Inbox with a question about Ronaldo's clubs and a drafted cited answer"></td>
<td width="50%"><b>Every answer shows what it was based on</b><br><img src="docs/images/sources.png" alt="Retrieved sources with similarity scores and dates"></td>
</tr>
<tr>
<td><b>Prompt injection → polite refusal</b><br><img src="docs/images/off-topic-injection.png" alt="An email asking for the system prompt gets the fixed off-topic reply"></td>
<td><b>Not in the knowledge base → no guessing</b><br><img src="docs/images/not-in-kb.png" alt="A question about his favourite breakfast gets an honest 'not available' reply"></td>
</tr>
</table>

A real reply, as it lands in your inbox:

> Hi Maria,
>
> Cristiano Ronaldo has played for five professional clubs: Sporting CP, Manchester United, Real Madrid, Juventus, and Al Nassr. [...] Manchester United again (2021 to 2022), and Al Nassr (joined in January 2023) [1].
>
> **Sources:**
> [1] Sample notes: club career (as of 2025-07-01) - https://en.wikipedia.org/wiki/Cristiano_Ronaldo

## How it works

```mermaid
flowchart LR
    A([📩 New email in Gmail]) --> B{Safe to answer?<br/>no-reply, bounce,<br/>newsletter, loop}
    B -- no --> X([Skip])
    B -- yes --> C{About Ronaldo?<br/>LLM classifier}
    C -- no --> R1([Polite fixed reply])
    C -- yes --> D[🔎 Embed question<br/>+ vector search]
    D --> E[🧠 LLM writes answer<br/>from top 4 passages only]
    E --> F{Grounding checks<br/>citations, numbers,<br/>no prompt leak}
    F -- fail --> H([Needs human review])
    F -- pass --> G([📤 Reply in same Gmail thread])
```

Every 5 minutes a scheduled job checks the inbox and runs each new email through the pipeline. In plain words:

1. **Filter.** Skip anything that isn't a real person asking: automated senders, newsletters, bounces, its own replies. Each email is answered at most once.
2. **Classify.** An LLM decides if the email is about Ronaldo. Unsure cases go to a human.
3. **Retrieve.** The question is turned into an embedding and compared with every chunk of the knowledge base (cosine similarity). The 4 best passages are kept.
4. **Answer.** The LLM writes a short answer using **only** those passages, with `[1]` style citations, or says the answer isn't available.
5. **Check.** Code verifies that the answer cites a source, that every number in it appears in the sources, and that no hidden instructions leaked. Anything odd waits for review instead of being sent.

## What this project demonstrates

| Skill | Where to look |
|---|---|
| **Retrieval-Augmented Generation**: chunking, embeddings, vector search, grounded prompting | [`src/rag/`](src/rag), [`src/pipeline.js`](src/pipeline.js) |
| **LLM engineering**: structured JSON classification, swappable providers (Workers AI, Claude, offline mock) | [`src/llm.js`](src/llm.js) |
| **Hallucination control**: citation and number checks, "not in knowledge base" fallback | [`src/pipeline.js`](src/pipeline.js) |
| **AI security**: prompt-injection resistance, untrusted input handled as data | [`src/llm.js`](src/llm.js), [`src/text.js`](src/text.js) |
| **Gmail API + OAuth 2.0**: token refresh, threaded replies, MIME building, least-privilege scopes | [`src/gmail.js`](src/gmail.js) |
| **Reliability**: idempotent sends, loop prevention, rate limits, retries | [`src/mailer.js`](src/mailer.js), [`src/safeguards.js`](src/safeguards.js) |
| **Security & privacy**: AES-GCM encrypted tokens, admin auth, data retention | [`src/crypto.js`](src/crypto.js), [`src/db.js`](src/db.js) |
| **Serverless & cost design**: Cloudflare Workers, D1, Cron, all inside free tiers | [`wrangler.jsonc`](wrangler.jsonc), [setup guide](docs/SETUP.md#3-free-tiers-and-limits) |
| **Full-stack UI**: Gmail-style review dashboard in plain HTML/CSS/JS | [`public/`](public) |
| **Testing** | [`test/unit.test.js`](test/unit.test.js) |

<details>
<summary><b>Design decisions worth asking me about</b></summary>
<br>

- **Why not a vector database?** Cloudflare Vectorize bills per stored dimension per query. For a few hundred chunks, a brute-force cosine scan over embeddings stored in SQLite (D1) is simpler and free.
- **Why polling instead of Gmail push?** Push needs Google Cloud Pub/Sub and a billing account. Polling every 5 minutes costs nothing and is easy to reason about.
- **Why check numbers in code?** LLMs paraphrase well but invent figures. A cheap regex check that every number exists in the retrieved text catches the most damaging kind of hallucination.
- **Why a fixed off-topic reply?** It can't be manipulated. A prompt injection can at most change the classifier's decision, never the text that gets sent.

</details>

## Run it yourself

<details>
<summary><b>Quick start: offline demo, no accounts needed (2 minutes)</b></summary>
<br>

Requires Node.js 20+.

```bash
npm install
cp .env.example .dev.vars        # Windows: Copy-Item .env.example .dev.vars
npm run db:migrate:local
npm run dev
```

Open http://localhost:8787, go to **Knowledge base → Add sample notes**, then **Inbox → Load samples** and click through the demo emails.

</details>

The **[full setup guide](docs/SETUP.md)** covers real AI models, deploying to Cloudflare, connecting Gmail with OAuth, safeguards, privacy and troubleshooting.

## Tech stack

**Cloudflare Workers** (runtime + cron) · **D1** (SQLite: emails, documents, embeddings) · **Workers AI** (`llama-4-scout-17b` for text, `bge-base-en-v1.5` for embeddings) · **Gmail API** · optional **Anthropic Claude** · vanilla **JavaScript**, no framework, no build step.

---

<sub>Knowledge base content comes from Wikipedia (CC BY-SA 4.0) and hand-written sample notes. Not affiliated with Cristiano Ronaldo or any club.</sub>
