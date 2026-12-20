# Lab 6 — Student Management System

This repository contains the **Lab 6 Student Management System — WebRTC variant**, preserving the working Lab 5 student frontend and backend functionality.

## Team

* **DAO MANH DUONG**
* **CHU NGOC TRUONG**

## Architecture

### Angular/AnalogJS frontend

The browser application uses Angular, AnalogJS, RxJS and server-side rendering. It provides JWT login and registration, protected student routes, SSR, dynamic student pages, CRUD UI, audit display, CSV import/export controls, WebRTC signaling, DataChannels and real-time student notifications.

### Java backend

Java 21 and Spring Boot own authentication and authorization, JWT issuance and refresh, business validation, student database operations and SQLite persistence. The backend uses jOOQ and Flyway.

A Java transactional outbox stores committed student mutation events alongside successful `STUDENT_CREATED`, `STUDENT_UPDATED` and `STUDENT_DELETED` transactions. The outbox dispatcher reads bounded batches, sends events to Node.js and retries failed deliveries with backoff. Node.js acknowledgement durably marks an event as delivered. Repeated delivery uses the same event ID, enabling deduplication after restarts or network interruptions.

### Native Node.js backend

The native Node.js HTTP service uses Werift for WebRTC and DataChannel transport. It owns the persistent audit journal, validates and deduplicates internal Java events, streams CSV import/export operations and sends real-time student notifications to authorized ADMIN sessions.

Accepted audit events are appended asynchronously to an NDJSON journal in the dedicated Docker volume. Node.js reconstructs deduplication state at startup and never truncates the journal during normal startup. It does not receive or use the JWT signing secret.

### CSV consistency

CSV import is insert-only: duplicate student ISU IDs are reported as conflicts and no existing record is overwritten. CSV export uses server-side revision metadata and detects concurrent export conflicts rather than downloading inconsistent revisions.

### HTTP routing and WebRTC transport

Nginx publishes the application frontend and routes:

* `/` to the Angular/AnalogJS SSR service;
* `/api/` to Spring Boot;
* `/api/webrtc/sessions*` to native Node.js signaling.

Node.js HTTP signaling remains on the private Docker network. Browser ICE, DTLS and SCTP traffic uses separate UDP transport on ports `56000-56010`; Nginx does not carry UDP WebRTC traffic.

## Lab 7 — RAG over a Telegram chat, assistant and playground

The Node.js service also hosts the Lab 7 module (`node-backend/src/ai`): background indexing of a Telegram chat
(queue, embeddings, vector store, WebSocket progress), question answering with cited source messages, a chat assistant
(**Stupid**) whose read-only tools run with the caller's own access token, and an animation playground.
Nginx additionally routes `/api/rag`, `/api/assistant`, `/api/playground` and `/ws/` to Node.js.
Start the vector database and local models with `COMPOSE_PROFILES=ai`. Documentation: [`docs/lab7`](docs/lab7/README.md).

## Docker Compose startup

Copy the safe example environment file:

```powershell
Copy-Item .env.example .env
```

Set the required local values in `.env`, then start the complete local deployment:

```powershell
docker compose up -d --build
```

The application is available through the configured frontend port, normally `http://localhost:80`. Docker Compose and Nginx configuration can be validated without rebuilding:

```powershell
docker compose config --quiet
docker compose exec nginx nginx -t
```

Stop the services while preserving named volumes:

```powershell
docker compose down
```

## Environment variables

Required variables include:

* `JWT_SECRET`: a locally generated application JWT signing secret;
* `LAB6_INTERNAL_TOKEN`: a strong shared Java-to-Node audit authentication token;
* `ADMIN_USERNAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_FULL_NAME`: initial administrator configuration;
* `WEBRTC_CANDIDATE_ADDRESS`: a host-reachable IPv4 address advertised to browsers;
* `FRONTEND_PORT` and `BACKEND_PORT`;
* `WEBRTC_UDP_PORT_MIN`, `WEBRTC_UDP_PORT_MAX`;
* `LAB6_AUDIT_NODE_URL` and `LAB6_AUDIT_DELIVERY_*` delivery settings;
* `JAVA_API_URL` and `JAVA_API_TIMEOUT_MS`;
* `WEBRTC_MAX_SESSIONS`, `WEBRTC_SESSION_IDLE_TIMEOUT_MS` and `WEBRTC_IDENTITY_REVALIDATION_MS`.

`ADMIN_PASSWORD` must contain a BCrypt hash, not plaintext. Existing databases do not update an account that was already created when an environment variable changes. Generate test credentials only in isolated environments.

Keep real secrets in local `.env` only. `.env.example` contains placeholders only.

## WebRTC network configuration

`WEBRTC_CANDIDATE_ADDRESS` must match an IPv4 address reachable from the browser host. On Windows, run:

```powershell
ipconfig
```

Select the Wi-Fi or Ethernet IPv4 address for the deployment host, set it in `.env`, and recreate only Node.js:

```powershell
docker compose up -d --force-recreate node-backend
```

The default UDP transport range is `56000-56010`. Keep the published range and firewall rules consistent. Local Docker-host connectivity has been verified. Internet/NAT traversal has not been verified and requires suitable STUN/TURN infrastructure.

## Persistent volumes

* `sqlite-data`: Java SQLite database;
* `node-audit-data`: Node.js append-only NDJSON audit journal.

Do not remove these volumes unless local data is intentionally being reset.

## GitHub Pages

GitHub Pages is a static frontend deployment. It can demonstrate the frontend build, but it is not a complete Lab 6 deployment. JWT authentication, Spring Boot, SQLite, Node.js audit storage, Nginx routing and UDP WebRTC require Docker Compose.
