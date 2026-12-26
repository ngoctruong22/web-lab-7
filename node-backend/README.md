# Native Node.js service

The native Node.js component of the project. It provides:

* **Lab 6**: WebRTC signaling and DataChannel operations through Werift, internal audit ingestion and a persistent append-only NDJSON journal;
* **Lab 7** (`src/ai`): RAG over a Telegram chat, the chat assistant with read-only student tools, the animation playground and the WebSocket that reports indexing progress.

Run it with `npm ci && npm start` (loads `../.env.local`; Node.js 24) and test it with `npm test` (143 tests, no Docker or model needed). See the repository `README.md` for the whole system and `docs/lab7/` for Lab 7 details.

## Lab 7 module (`src/ai`)

```
src/ai/
  config.js            environment -> settings (all optional, safe defaults)
  auth/                IdentityVerifier: every request is checked against Java with the caller's Bearer token
  data/                chat data contract: ChatDataProvider / NormalizedMessage (+ .d.ts, JSON Schema), mock, JSONL
  data/telegram/       the Telegram data-processing module: streaming reader, message normalization, provider with diagnostics
  rag/                 cleaning, chunking, embeddings (Ollama, hash), vector stores (Qdrant, local), indexer, job queue, retrieval + answer verification
  llm/                 Ollama provider (streaming, tools, JSON output) and an offline mock
  agent/               the command-line agent: skills (<name>.js + <name>.md), semantic skill selection, response parser, runner
  assistant/           history store (one file per user), slash commands, read-only student tools, tool loop (mode `tools`)
  playground/          scene schema + validator, templates, prompt with one-shot examples, generation service
  realtime/            WebSocket hub for indexing progress
  routes.js            HTTP routes (JSON and Server-Sent Events)
  index.js             wiring (createAiModule)
```

Routes (all need `Authorization: Bearer <access token>`; Nginx forwards `/api/rag`, `/api/assistant`, `/api/playground` and `/ws/` here):

* `GET /api/rag/status`, `POST /api/rag/index` (ADMIN), `GET /api/rag/jobs[/{id}]`, `POST /api/rag/jobs/{id}/cancel` (ADMIN), `POST /api/rag/ask`, `GET /api/rag/messages/{id}`
* `POST /api/assistant/chat` (JSON, or SSE with `Accept: text/event-stream`), `GET|POST /api/assistant/conversations`, `GET|DELETE /api/assistant/conversations/{id}`, `GET /api/assistant/commands`, `GET /api/assistant/tools`
* `GET /api/playground/info`, `POST /api/playground/generate`
* `WS /ws/rag`: the first message must be `{"type":"auth","token":"..."}`; then `job.progress` events carry the job id, stage and processed fragments.

### Configuration

All variables are optional. Defaults and the full table are in the repository `README.md` (section "Configuration reference").
The most useful ones: `LLM_PROVIDER` (`ollama`|`mock`), `LLM_MODEL`, `OLLAMA_URL`, `EMBEDDING_PROVIDER` (`ollama`|`hash`), `EMBEDDING_MODEL`,
`VECTOR_STORE` (`qdrant`|`local`), `CHAT_DATA_PROVIDER` (`mock`|`jsonl`|`telegram-export`|`module`), `CHAT_DATA_PATH`, `CHAT_DATA_MODULE`, `RAG_MIN_SCORE`, `AI_DATA_DIR`, `AI_ENABLED`.

An offline run with no model: `LLM_PROVIDER=mock EMBEDDING_PROVIDER=hash VECTOR_STORE=local`.

### Security rules

* No access token, an invalid token or the internal Java-to-Node token: `401`. Identity always comes from Java (`/api/auth/identity`); the JWT is never decoded here.
* The LLM can call only read-only tools, always with the caller's own token; the student `notes` field never reaches the model.
* Conversation history is a file per user named by a hash of the verified username.
* Starting, rebuilding and cancelling indexing is ADMIN only.

### Plugging in the Telegram data module

Implement the `ChatDataProvider` interface (`src/ai/data/chat-data.d.ts`) and either export `createChatDataProvider(options)` from a module (`CHAT_DATA_PROVIDER=module`, `CHAT_DATA_MODULE=...`) or write a `.jsonl` file with one `NormalizedMessage` per line (`CHAT_DATA_PROVIDER=jsonl`). Validate the result with:

```bash
CHAT_DATA_PROVIDER=jsonl CHAT_DATA_PATH=../chat-data/chat.jsonl npm run check:chat-data
```

See `docs/lab7/DATA_CONTRACT.md`. For a Telegram Desktop `result.json` use `CHAT_DATA_PROVIDER=telegram-export` (see `docs/lab7/TELEGRAM_MODULE.md`); `npm run telegram:convert -- <result.json> <out.jsonl>` writes the normalized messages as `.jsonl`.

### Tests

`npm test` runs everything with `node --test`: the data contract, cleaning and chunking, local and Qdrant stores (Qdrant against a fake fetch; a real Qdrant was also tried), the indexing pipeline and job queue, RAG answers (full, partial, none, invalid citations, bad model output), the playground schema and generation, tool validation, and end-to-end HTTP/SSE/WebSocket scenarios against a fake Java backend, including that the LLM tools use the caller's own token and that users cannot see each other's history.

## Lab 6: Nginx integration

The Node.js HTTP process listens on port `3001` inside the Docker network. Nginx is the public HTTP gateway:

* `POST /api/webrtc/sessions` is proxied to `node-backend:3001`;
* `DELETE /api/webrtc/sessions/{sessionId}` is proxied to the same private service;
* `/api/rag`, `/api/assistant`, `/api/playground` and the WebSocket `/ws/` (Lab 7) are proxied to the same service, with response buffering off so the chat can stream;
* ordinary `/api/` requests are proxied to Java;
* `/` is proxied to the Angular/AnalogJS SSR service.

Node.js HTTP is not published to the host. Nginx does not proxy WebRTC ICE, DTLS or SCTP UDP traffic.

The browser creates an ordered, reliable `lab6` RTCDataChannel after authenticated SDP signaling. Signaling requires a Java access token; Node.js asks Java for the authoritative identity and permits only `ADMIN` sessions. It does not decode JWTs or receive the JWT signing secret.

Identity is revalidated periodically and before privileged operations and notifications. Sessions expire after 15 minutes without client activity.

The DataChannel protocol supports bounded audit pagination and filtering, sequential CSV import with cancellation and staged CSV export with revision consistency. Import and export are limited to 10,000 rows and 32 MiB. CSV payloads use 6 KiB base64 chunks. The client acknowledges each import chunk, and the server applies DataChannel `bufferedAmount` backpressure for outgoing messages. Only one CSV operation may run per session.

## Audit journal

Java writes student mutation events to a transactional SQLite outbox and delivers them to `POST /internal/audit/events`. The Node.js endpoint:

* authenticates the dedicated internal token;
* validates event schema and supported event types;
* appends accepted events asynchronously to `AUDIT_JOURNAL_PATH`;
* acknowledges persistence only after a durable append;
* deduplicates events by event ID;
* reconstructs deduplication state after restart.

Malformed or incomplete journal records are handled safely without truncating existing data during normal startup. Audit records remain inaccessible over the public HTTP API.

## ICE and Docker networking

The default ICE UDP range is `56000-56010`. `WEBRTC_MAX_SESSIONS` defaults to 8 and cannot exceed the configured UDP range capacity.

Set `WEBRTC_CANDIDATE_ADDRESS` to an IPv4 address reachable by browsers. For a browser on the Docker host LAN, this is typically the host LAN address. On Windows, obtain it with `ipconfig`, update `.env`, and recreate only Node.js:

```powershell
docker compose up -d --force-recreate node-backend
```

Node.js binds to `0.0.0.0` and advertises the configured host address through the published UDP range. The default configuration has no STUN or TURN service. Docker bridge candidates are not necessarily reachable outside the bridge, and networks behind NAT or restrictive firewalls require separately configured TURN infrastructure.

## Docker integration

Compose publishes only UDP ports `56000-56010` for WebRTC. It does not publish Node.js port `3001` or expose `/internal/audit/events` to the host.

The Node.js audit journal is stored in the dedicated `node-audit-data` volume at `AUDIT_JOURNAL_PATH=/app/data/audit-events.ndjson`.

## Verification

Use isolated test credentials and temporary volumes for Node.js tests. Do not target the persistent application SQLite database or audit journal. Local Werift peer-to-peer and Docker browser workflows have verified DataChannel transport and application operations.
