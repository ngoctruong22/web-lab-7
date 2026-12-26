# Student Management System — Lab 7 (RAG over a Telegram chat, assistant, playground)

A student management system (Angular/AnalogJS frontend, Spring Boot backend, native Node.js service) that now also
contains **Lab 7**: question answering over the Telegram chat «ВЯЗЬМА БАРАХОЛКА» with cited source messages, a chat
assistant called **Stupid** that can look up student data, and an animation **playground** driven by an LLM.

It builds on everything from Labs 1–6: login/JWT, student CRUD, audit journal, CSV import/export and real-time
notifications over WebRTC DataChannels are unchanged.

## Team

* **DAO MANH DUONG**
* **CHU NGOC TRUONG**

## Contents

1. [What is in the project](#what-is-in-the-project)
2. [Architecture](#architecture)
3. [Quick start with Docker](#quick-start-with-docker)
4. [Run modes](#run-modes)
5. [Running without Docker (development)](#running-without-docker-development)
6. [Using the Lab 7 features](#using-the-lab-7-features)
7. [Connecting the real Telegram chat](#connecting-the-real-telegram-chat)
8. [Configuration reference](#configuration-reference)
9. [Security model](#security-model)
10. [API overview](#api-overview)
11. [Tests](#tests)
12. [Troubleshooting](#troubleshooting)
13. [Lab 6 notes: WebRTC, volumes, GitHub Pages](#lab-6-notes-webrtc-volumes-github-pages)
14. [More documentation](#more-documentation)

## What is in the project

| Part | Technology | Responsibility |
|---|---|---|
| `frontend/` | Angular 22, AnalogJS (Vite + Nitro SSR) | UI: students, **RAG page**, **chat sidebar**, **playground**, login |
| `backend/` | Java 21, Spring Boot, jOOQ, Flyway, SQLite | authentication, JWT, student data, audit outbox. **Not changed in Lab 7** |
| `node-backend/` | Node.js 24, Werift, ws | WebRTC + audit journal (Lab 6) and the Lab 7 module `src/ai`: RAG, assistant, playground, WebSocket progress |
| `nginx/` | Nginx | single public entry point and routing |
| Qdrant, Ollama | Docker images (profile `ai`) | vector database, local language model and embeddings |
| `chat-data/` | — | where the exported Telegram chat is placed |
| `docs/lab7/` | Markdown | run guide, architecture, data contract, report draft |

Lab 7 features:

* **RAG page `/rag`** — index status, background indexing with live progress (job id, stage, processed chunks), a
  question box, the answer, and the source messages (quote, author, date, message id). If the chat only confirms part
  of the answer, the page says what is missing; if nothing confirms it, it says so.
* **Chat sidebar** — a panel on the right, like the Chat view of VS Code: toggle button in the header
  (or `Ctrl+Alt+B`), drag handle with throttled resizing, conversation history, slash commands.
* **Assistant "Stupid"** — answers questions about students through read-only tools (list, count, search, get,
  statistics) and about the Telegram chat. Every tool call runs with the caller's own access token.
* **Playground `/playground`** — the LLM builds an animated scene (template or full JSON scene); the browser parses it
  and plays it with SVG + the Web Animations API. Triggered from chat with `/idiot <description>`.
* **The assistant decides by itself** — with one command-line tool it picks a *skill* from the few that fit the
  request (chosen by meaning, not from a list of dozens), so even small local models are not flooded with context.
  Skills cover students, ads, scenes, screen overlays, **appearance (light/dark, size, colors)**, layout and the project
  guides. See [`docs/lab7/AGENT_CLI.md`](docs/lab7/AGENT_CLI.md).
* **Data interface** — `ChatDataProvider` / `NormalizedMessage`: the single contract between the Telegram data module
  and the project, so the raw-data module can be developed and plugged in separately.

## Architecture

```mermaid
flowchart LR
  B[Browser<br/>Angular + AnalogJS] -->|HTTP /| N[Nginx]
  N -->|/| F[Frontend SSR :3000]
  N -->|/api/| J[Spring Boot :8080<br/>auth, students, SQLite]
  N -->|/api/webrtc, /api/rag,<br/>/api/assistant, /api/playground,<br/>/ws/| X[Node.js :3001]
  J -->|audit events| X
  X -->|who is this token?<br/>student queries with the user's token| J
  X --> Q[(Qdrant<br/>vectors)]
  X --> O[Ollama<br/>LLM + embeddings]
  X --> D[(chat-data/<br/>Telegram export)]
  B -. WebRTC UDP 56000-56010 .-> X
```

Inside the Node.js `src/ai` module:

```
Telegram data module ──► ChatDataProvider ──► cleaning ──► chunking ──► embeddings ──► vector store
 (NormalizedMessage)            ▲                 job queue + worker ─────────┘            │
                                │                 WebSocket progress ◄────────────────────┤
 question ──► embed ──► search ─┴─► top fragments ──► LLM ──► verified citations ──► answer + sources
```

* Nginx publishes the frontend and routes `/api/` to Java; `/api/webrtc/sessions*`, `/api/rag`, `/api/assistant`,
  `/api/playground` and `/ws/` go to Node.js. Node.js HTTP stays on the private Docker network.
* Java owns authentication. Node.js never decodes a JWT or sees the signing secret: it asks Java who a token belongs to.
* Where things are stored: students — Java/SQLite; vectors — Qdrant (or local files); indexing jobs and the audit
  journal — Node.js volume; **conversation history — Node.js server, one file per user**; playground — nowhere (no memory).

Details and design decisions: [`docs/lab7/ARCHITECTURE.md`](docs/lab7/ARCHITECTURE.md).

## Quick start with Docker

Requirements: Docker with Compose v2. For the full AI mode: about 16 GB of RAM and ~10 GB of disk for the models (a
GPU is optional but makes the 7B model much faster).

1. Create the environment file and fill in the required values:

   ```powershell
   Copy-Item .env.example .env        # Linux/macOS: cp .env.example .env
   ```

   Set at least: `JWT_SECRET`, `LAB6_INTERNAL_TOKEN` (32+ random bytes), `ADMIN_USERNAME`, `ADMIN_EMAIL`,
   `ADMIN_PASSWORD` (a **BCrypt hash**, not the password; put it in single quotes because of the `$` signs),
   `ADMIN_FULL_NAME`, and `WEBRTC_CANDIDATE_ADDRESS` (see [WebRTC](#lab-6-notes-webrtc-volumes-github-pages)).
   An example of generating a BCrypt hash:

   ```bash
   docker run --rm httpd:2.4-alpine htpasswd -nbBC 10 admin 'YourPassword' | cut -d: -f2 | sed 's/^\$2y/$2a/'
   ```

   The "Lab 7" block of `.env.example` can stay as it is: it starts Qdrant and Ollama (`COMPOSE_PROFILES=ai`) and uses
   the synthetic `mock` chat, so everything can be tried straight away.

2. Start everything:

   ```powershell
   docker compose up -d --build
   docker compose logs -f ollama-pull   # first start only: downloads qwen2.5:7b-instruct and bge-m3 (several GB)
   ```

   The site is at `http://localhost` (or the `FRONTEND_PORT` you set). Wait until `ollama-pull` has exited before asking
   the assistant questions.

3. Sign in as the administrator, open **RAG** in the header, press **Индексировать**, watch the progress bar, then ask a
   question. Open the chat with the icon in the top right corner (or `Ctrl+Alt+B`).

Stop while keeping data: `docker compose down`. Validate the configuration without rebuilding:

```powershell
docker compose config --quiet
docker compose exec nginx nginx -t
```

## Run modes

| Goal | Settings in `.env` |
|---|---|
| **Full AI** (default) | `COMPOSE_PROFILES=ai`, `LLM_PROVIDER=ollama`, `EMBEDDING_PROVIDER=ollama`, `VECTOR_STORE=qdrant` |
| **Smaller / faster model** (weak machine) | as above, plus `LLM_MODEL=qwen2.5:3b-instruct` (tool calling is supported) |
| **Demo without any model** (no downloads, runs anywhere) | `COMPOSE_PROFILES=` (empty), `LLM_PROVIDER=mock`, `EMBEDDING_PROVIDER=hash`, `VECTOR_STORE=local`. Answers are prefixed with `[mock]`, search matches words, not meaning |
| **Without the Lab 7 module** | `AI_ENABLED=false` (the Lab 6 service works as before) |

`mock` mode exists so the whole flow (queue, WebSocket progress, citations, tools, playground) can be demonstrated and
tested offline. It is not a language model.

## Running without Docker (development)

Requirements: Java 21, Node.js 24, and (for real AI) [Ollama](https://ollama.com) and optionally Qdrant.

1. **Java backend** (port 8080). The backend reads `backend/.env` (`backend/` must be the working directory):

   ```bash
   cp .env.example backend/.env
   # edit backend/.env: JWT_SECRET, ADMIN_*, LAB6_INTERNAL_TOKEN, DB_URL=jdbc:sqlite:students.db
   # and point the audit delivery at the local Node service:
   #   LAB6_AUDIT_NODE_URL=http://localhost:3001/internal/audit/events
   cd backend && ./mvnw spring-boot:run
   ```

2. **Node.js service** (port 3001). `npm start` loads `.env.local` from the repository root:

   ```bash
   cp .env.example .env.local
   # edit .env.local: the same LAB6_INTERNAL_TOKEN, and
   #   JAVA_API_URL=http://localhost:8080
   #   VECTOR_STORE=local              # no Qdrant needed
   #   OLLAMA_URL=http://localhost:11434
   #   CHAT_DATA_PATH=../chat-data/result.json   (only for telegram-export / jsonl)
   cd node-backend && npm ci && npm start
   ```

   For a run with no model at all add `LLM_PROVIDER=mock` and `EMBEDDING_PROVIDER=hash` to `.env.local`.

3. **Models** (real AI mode only):

   ```bash
   ollama pull qwen2.5:7b-instruct
   ollama pull bge-m3
   ```

4. **Frontend** (port 4200; proxies `/api` to 8080, the Node.js paths to 3001 and `/ws` to 3001 with WebSocket upgrade):

   ```bash
   cd frontend && npm ci && npm run dev      # http://localhost:4200
   ```

   Production build: `npm run build && npm run start:prod` (port 3000). Without Nginx, the production Nitro server
   proxies the REST/SSE calls but not the WebSocket; the RAG page then falls back to polling for progress automatically.

## Using the Lab 7 features

### Chat sidebar and slash commands

The toggle is the "layout" icon in the header, next to the profile button (`Ctrl+Alt+B` does the same). Drag the left
edge of the panel to resize it (double-click resets, arrow keys work on the focused edge); the width and the open/closed
state are remembered. On phones, and when maximised, the chat covers the window.

Type `/` for the command menu (a backslash works too: `\idiot`).

| Command | What it does | Remembered in history |
|---|---|---|
| *(plain message)* | the assistant decides what to do: answer, read data, change the screen ("switch the app to dark mode", "how many students in M3101", "make it snow") | yes |
| `/cli <command>` | run one command of the assistant's command line yourself, no model (`/cli help`, `/cli appearance theme dark`) | no |
| `/rag <question>` | answer strictly from the Telegram chat, with sources | yes |
| `/students <question>` | question about students (tools only) | yes |
| `/stats [group\|dorm\|foreigner\|year]` | student statistics, no LLM | yes |
| `/find <text>` | find students by name, group or room, no LLM | yes |
| `/idiot <description>` | build and play an animated scene in the playground | **no** |
| `/templates` | list the playground templates | no |
| `/index [status\|start\|rebuild]` | indexing status; start/rebuild is ADMIN only | no |
| `/status` | LLM, embeddings, index and session state | no |
| `/clear` | clear the current conversation | no |
| `/help` | list commands | no |

Ordinary questions and answers are stored on the Node.js server per user and form the context of the next prompt.
The playground is intentionally stateless: it keeps nothing and the model gets no history, so it does not "get confused".

### RAG page

1. An ADMIN presses **Индексировать** (incremental: unchanged fragments are skipped) or **Пересобрать** (from scratch).
   The request returns a job id immediately; the page shows the stage, processed messages/fragments, the result summary
   (period, messages kept/dropped by reason, fragments, models, store) or the error that interrupted the run.
2. Anyone signed in can ask. The answer is `Подтверждено перепиской`, `Подтверждено частично` (with what is missing),
   or `Подтверждения в переписке нет`. Every source shows the verified quote, author, date and message id, and can
   open the **original** message. "Как получен ответ" shows what was retrieved, the scores, timings and the raw model output.

### Playground

Open `/playground`, type a description (or click an example) or use `/idiot` in the chat. "JSON сцены" shows the scene,
"Своя сцена" lets you paste your own JSON (it goes through the same validation), and the last panel shows the schema
and templates the model is given.

## Connecting the real Telegram chat

The project only knows the `ChatDataProvider` interface; the module that turns raw Telegram data into
`NormalizedMessage` plugs in through configuration. Put the files into `chat-data/` (mounted read-only; ignored by git).

| `CHAT_DATA_PROVIDER` | Needs | Use |
|---|---|---|
| `mock` | nothing | synthetic 600-message flea-market chat (default) |
| `telegram-export` | `CHAT_DATA_PATH` → Telegram Desktop `result.json` | the Telegram data-processing module: streams the file, maps text, entities, media, polls, service events, reports problems ([details](docs/lab7/TELEGRAM_MODULE.md)) |
| `jsonl` | `CHAT_DATA_PATH` → file, one `NormalizedMessage` per line | easiest way to plug in any exporter |
| `module` | `CHAT_DATA_MODULE` → JS file exporting `createChatDataProvider(options)` | the dedicated data-processing module |

Check any source before indexing:

```bash
cd node-backend
CHAT_DATA_PROVIDER=telegram-export CHAT_DATA_PATH=../chat-data/result.json npm run check:chat-data
```

For a Telegram export the module's own warnings are printed too (media not exported, a `date` that disagrees with
`date_unixtime`, skipped messages...). `npm run telegram:convert -- result.json chat.jsonl` writes the normalized messages
as `.jsonl` so you can inspect them. Time zone, date source, strict mode and the chat to read from a whole-account export
are set with `TELEGRAM_UTC_OFFSET_MINUTES`, `TELEGRAM_DATE_SOURCE`, `TELEGRAM_STRICT`, `TELEGRAM_CHAT`.

It validates every message against the contract and prints the period, the counts, what cleaning would drop and the
number of chunks. Full contract, field rules and a mock example: [`docs/lab7/DATA_CONTRACT.md`](docs/lab7/DATA_CONTRACT.md).

## Configuration reference

Lab 6 variables are described in `.env.example` (`JWT_SECRET`, `LAB6_INTERNAL_TOKEN`, `ADMIN_*`, `WEBRTC_*`,
`JAVA_API_URL`, `JAVA_API_TIMEOUT_MS`, `FRONTEND_PORT`, `BACKEND_PORT`...). Keep real secrets in the local `.env` only;
`.env.example` contains placeholders.

Lab 7 (all optional, with defaults):

| Variable | Default | Meaning |
|---|---|---|
| `AI_ENABLED` | `true` | turn the whole module off |
| `LLM_PROVIDER` | `ollama` | `ollama` or `mock` |
| `LLM_MODEL` | `qwen2.5:7b-instruct` | chat model (must support tool calling) |
| `LLM_NUM_CTX`, `LLM_TEMPERATURE` | `8192`, `0.2` | context window, temperature |
| `OLLAMA_URL` | `http://ollama:11434` (Docker) | Ollama address |
| `EMBEDDING_PROVIDER` | `ollama` | `ollama` or `hash` (offline, not semantic) |
| `EMBEDDING_MODEL` | `bge-m3` | multilingual embeddings, 1024 dimensions |
| `EMBED_BATCH_SIZE` | `16` | chunks per embedding request |
| `VECTOR_STORE` | `qdrant` (Docker) / `local` | `qdrant` or `local` (files in the data dir) |
| `QDRANT_URL`, `QDRANT_COLLECTION`, `QDRANT_API_KEY` | `http://qdrant:6333`, `telegram_chat`, — | Qdrant connection |
| `CHAT_DATA_PROVIDER`, `CHAT_DATA_PATH`, `CHAT_DATA_MODULE` | `mock`, —, — | where the chat comes from |
| `TELEGRAM_UTC_OFFSET_MINUTES`, `TELEGRAM_DATE_SOURCE`, `TELEGRAM_STRICT`, `TELEGRAM_CHAT` | `0`, `unixtime`, `false`, — | Telegram export: UTC offset for messages without `date_unixtime`, which date to trust, stop on the first bad message, chat of a whole-account export |
| `CHAT_ID`, `CHAT_TITLE` | `vyazma-baraholka`, `ВЯЗЬМА БАРАХОЛКА` | chat identity |
| `CHUNK_MAX_CHARS`, `CHUNK_BURST_MINUTES` | `900`, `3` | chunk size limit; merge window for one author's consecutive messages |
| `RAG_TOP_K` | `6` | fragments passed to the model |
| `RAG_MIN_SCORE`, `RAG_RELATIVE_CUTOFF` | `0.35`, `0.7` | minimum cosine score; keep fragments within this ratio of the best one |
| `RAG_CONTEXT_MAX_CHARS` | `6000` | character budget of the context |
| `ASSISTANT_NAME` | `Stupid` | agent name |
| `ASSISTANT_MODE` | `cli` | `cli`: one command-line tool, skills chosen by meaning; `tools`: all tools described up front |
| `AGENT_PROTOCOL`, `AGENT_SKILL_SELECTION`, `AGENT_SKILL_TOP_K` | `tool`, `semantic`, `4` | native tool call or `$ command` text lines; show the best K skills or all; K |
| `AGENT_MAX_ROUNDS`, `AGENT_CONTEXT_CHARS`, `AGENT_OUTPUT_CHARS`, `AGENT_MAX_TOKENS` | `6`, `12000`, `1800`, `3072` | steps per message, context budget, size of one command output, tokens per model step |
| `GUIDE_DIR` | `/app/guides` (Docker) | extra folder of guides for the `docs` skill |
| `ASSISTANT_HISTORY_CHARS` | `8000` | history that goes into the next prompt |
| `AI_DATA_DIR` | `./data` (`/app/data` in Docker) | jobs, history, local vectors |

`RAG_MIN_SCORE` depends on the embedding model: calibrate it on the real chat using the scores shown under
"Как получен ответ".

## Security model

* **Every request to the AI endpoints and the WebSocket must carry the user's access token.** Node.js asks the Java
  backend who the token belongs to; no token, an invalid token or the internal service token gives `401`. The WebSocket
  authenticates with its first message (the token is never in the URL) and is re-verified periodically.
* **The LLM tools act with the caller's token only.** There is no service account: Java decides what the user may
  read. Tool arguments are validated, results are size-capped, and the student `notes` field is never given to the model.
* **The tools are read-only.** Chat messages and student fields are untrusted text; a model that reads an injected
  instruction cannot change anything.
* **Users are isolated.** Conversation history is stored in a file named by the hash of the verified username; another
  user cannot list, open, continue or delete it. The chat state in the browser is dropped when the signed-in user changes.
* Only an ADMIN can start, rebuild or cancel indexing.
* Citations are verified on the server: a cited message must have been in the retrieved context and a quote must be
  verbatim; otherwise the shown quote is replaced and the answer cannot count as "confirmed".
* The scene from the model is validated on the server and parsed again in the browser against an allow-list; the DOM is
  built without `innerHTML`.
* Per-user and global concurrency limits protect the local model (`429`).

## API overview

All routes require `Authorization: Bearer <access token>` (through Nginx the prefix is `/api`).

| Route | Description |
|---|---|
| `GET /api/rag/status` | index, dataset, model and last job status |
| `POST /api/rag/index` | **ADMIN**: queue indexing `{mode: incremental\|rebuild}` → `202 {jobId}` |
| `GET /api/rag/jobs`, `GET /api/rag/jobs/{id}`, `POST /api/rag/jobs/{id}/cancel` | jobs |
| `POST /api/rag/ask` | `{question}` → `{status, answer, missing, sources[], trace}` |
| `GET /api/rag/messages/{id}` | the original message of the export |
| `POST /api/assistant/chat` | `{message, conversationId?}`; with `Accept: text/event-stream` it streams events (`meta`, `status`, `tool.start`, `tool.end`, `delta`, `sources`, `playground`, `done`, `error`) |
| `GET/POST /api/assistant/conversations`, `GET/DELETE …/{id}` | history |
| `GET /api/assistant/commands`, `GET /api/assistant/tools` | slash commands, tool catalog |
| `GET /api/playground/info`, `POST /api/playground/generate` | schema and templates; build a scene from a prompt |
| `WS /ws/rag` | first message `{"type":"auth","token":…}`; then `job.progress {job}` events |

## Tests

```bash
cd node-backend && npm test        # 143 tests: data contract, cleaning, chunking, vector stores, queue, RAG, tools, HTTP, WebSocket
cd frontend && npm ci && npm test  # Vitest
cd frontend && npx tsc --noEmit -p tsconfig.app.json && npm run build
```

Notes on the current state:

* The Node.js tests run against a fake Java backend and the `mock` LLM; they need no Docker or Ollama.
* `QdrantVectorStore` was additionally exercised against a real Qdrant server (indexing, resume, search, stale removal,
  dimension change).
* Before Lab 7 the frontend suite already had 3 failing tests and `student.validation.spec.ts` does not compile; these are
  unrelated to Lab 7 and were left as they were.
* Not verified in the development environment: real Ollama models, a real browser run of the UI, the Java backend (it was
  not changed) and real Telegram data. Calibrate `RAG_MIN_SCORE` on real data.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Chat says the model is unreachable or `model not found` | Ollama is not running or the model is not downloaded: `docker compose logs ollama-pull`, or `ollama pull <model>`. `/status` in the chat shows the state |
| Answers take minutes | the 7B model on CPU. Use `LLM_MODEL=qwen2.5:3b-instruct` or enable the GPU block in `docker-compose.yml` |
| RAG page: "Индекс пуст" | an ADMIN has to press **Индексировать** first |
| `409 … built with a different embedding model` | `EMBEDDING_MODEL` changed: press **Пересобрать** |
| Progress bar updates every ~1.5 s and the page says "WebSocket недоступен" | the WebSocket upgrade does not reach Node.js (a proxy in between). Nginx and `npm run dev` handle it; the page keeps working through polling |
| `401` in the chat after a long idle | the session expired; sign in again |
| Node.js exits with `LAB6_INTERNAL_TOKEN must contain at least 32 bytes` | set a longer token in `.env` / `.env.local` |
| Search finds irrelevant ads or nothing | tune `RAG_MIN_SCORE`; look at "Как получен ответ"; make sure `EMBEDDING_PROVIDER` is not `hash` |

## Lab 6 notes: WebRTC, volumes, GitHub Pages

### WebRTC network configuration

`WEBRTC_CANDIDATE_ADDRESS` must match an IPv4 address reachable from the browser host. On Windows run `ipconfig`, pick the
Wi-Fi or Ethernet IPv4 address, set it in `.env`, and recreate only Node.js:

```powershell
docker compose up -d --force-recreate node-backend
```

The default UDP range is `56000-56010`; keep the published range and firewall rules consistent. Nginx does not carry
UDP WebRTC traffic. Local Docker-host connectivity has been verified; Internet/NAT traversal needs STUN/TURN infrastructure.

### Persistent volumes

* `sqlite-data`: Java SQLite database;
* `node-audit-data`: Node.js audit journal, indexing jobs, conversation history and local vectors (`AI_DATA_DIR=/app/data`);
* `qdrant-data`: Qdrant vectors; `ollama-models`: downloaded models.

Do not remove these volumes unless local data is intentionally being reset (conversation history lives in
`node-audit-data`).

### GitHub Pages

GitHub Pages is a static frontend deployment. It can show the frontend build, but not a working system: authentication,
Spring Boot, SQLite, Node.js, Nginx routing, WebRTC and all Lab 7 features require Docker Compose.

## More documentation

* [`docs/lab7/README.md`](docs/lab7/README.md) — Lab 7 guide (Russian)
* [`docs/lab7/ARCHITECTURE.md`](docs/lab7/ARCHITECTURE.md) — diagram, design decisions, what each module does
* [`docs/lab7/DATA_CONTRACT.md`](docs/lab7/DATA_CONTRACT.md) — the interface for the Telegram data module
* [`docs/lab7/AGENT_CLI.md`](docs/lab7/AGENT_CLI.md) — how the assistant decides, skills, context savings, UI control
* [`docs/lab7/TELEGRAM_MODULE.md`](docs/lab7/TELEGRAM_MODULE.md) — the module that processes the raw Telegram export
* [`docs/lab7/REPORT.md`](docs/lab7/REPORT.md) — report draft and answers to the control questions
* [`node-backend/README.md`](node-backend/README.md), [`frontend/README.md`](frontend/README.md), [`chat-data/README.md`](chat-data/README.md)
