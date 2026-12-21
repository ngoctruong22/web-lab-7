# Chat data contract

The RAG module knows **nothing** about raw Telegram files. The module that parses the export (or calls
the Telegram API) hands the project cleaned-up, normalised data through one interface, and the project
never looks at Telegram's JSON again. Anything that implements the interface can be plugged in: the real
exporter, the bundled mock, a JSONL file, a test double.

```
raw Telegram data ──(data-processing module)──▶ NormalizedMessage ──(this project)──▶ cleaning ─▶ chunking
                                                                                    ─▶ ChatChunk ─▶ embeddings ─▶ vector store
```

The TypeScript definitions are the source of truth: [`node-backend/src/ai/data/chat-data.d.ts`](../../node-backend/src/ai/data/chat-data.d.ts).
A JSON Schema for one message: [`chat-data.schema.json`](../../node-backend/src/ai/data/chat-data.schema.json).

## 1. What the data-processing module delivers: `NormalizedMessage`

```jsonc
{
  "schemaVersion": 1,
  "id": "1004",                      // STRING (Telegram ids are int64), unique within the chat
  "chatId": "vyazma-baraholka",
  "kind": "message",                 // "message" | "service" (join/leave/pin...)
  "date": "2025-01-10T08:31:00.000Z",// ISO-8601 UTC
  "editedAt": null,
  "author": { "id": "user101", "name": "Иван Петров", "username": null },
  "text": "Продам диван угловой, серый.\nЦена 5600 руб.",  // plain text, no markup
  "replyToId": null,                 // id of the message this one answers (the thread-aware chunking needs it)
  "threadId": null,                  // forum topic
  "forwardedFrom": null,
  "attachments": [ { "type": "photo" } ],   // photo|video|document|audio|voice|sticker|animation|contact|location|poll|other
  "entities":    [ { "type": "phone", "text": "8-900-000-00-84" } ],  // url|phone|email|mention|hashtag|other
  "lang": "ru",
  "cleaning": { "excluded": false, "reasons": [] },   // optional: set when YOU already cleaned
  "extra": {}                         // free-form, passed through untouched
}
```

Rules:

1. **Ids are strings.** `"9007199254740993"` must stay `"9007199254740993"`.
2. **Dates are ISO-8601 in UTC.** Telegram Desktop's `"date"` is local time without a zone: use `date_unixtime`.
3. **Chronological order** (date, then id), stable between calls.
4. **Nothing is dropped silently.** Service messages and media-only messages are returned (`kind: "service"`, empty `text`). The project decides what to exclude and reports the numbers. If you already filter, say so with `capabilities.preCleaned` and/or `cleaning.excluded`.
5. `text` is **plain text**: markdown/HTML removed, links/phones/mentions listed in `entities`.
6. `replyToId` must be filled whenever Telegram has it, and `capabilities.replyLinks` set accordingly.
7. `author.name` is never empty (`"Unknown"`).

## 2. The provider interface: `ChatDataProvider`

```ts
interface ChatDataProvider {
  readonly id: string;                                   // "telegram-export"
  describe(): Promise<DatasetInfo>;                      // title, period, messageCount, capabilities
  messages(query?: MessageQuery): AsyncIterable<NormalizedMessage>;  // since/until/afterId/limit/kinds
  getMessage(id: string): Promise<NormalizedMessage | null>;         // the ORIGINAL message (see below)
  getMessages(ids: string[]): Promise<NormalizedMessage[]>;
  chunks?(): AsyncIterable<ChatChunk>;                   // optional: bring your own chunks
  close?(): Promise<void>;
}
```

`getMessage` is how an answer is traced back to the chat: a chunk stores `messageIds`; the page can fetch
the original message by id. `describe().capabilities`:

| flag | meaning |
|---|---|
| `preCleaned` | you removed service/noise messages already |
| `providesChunks` | `chunks()` is implemented and should be used instead of the built-in chunker |
| `incremental` | `messages({ afterId })` / `{ since }` are honoured |
| `replyLinks` | `replyToId` is filled |

## 3. Three ways to plug in

**a) A module (full control).** Set `CHAT_DATA_PROVIDER=module` and `CHAT_DATA_MODULE=/path/to/provider.mjs`:

```js
// provider.mjs
import { BaseChatDataProvider, normalizeMessage } from '<path to>/node-backend/src/ai/data/index.js';

class MyProvider extends BaseChatDataProvider {
  constructor(options) { super({ id: 'my-telegram', chatId: options.chatId, title: options.title }); this.path = options.path; }
  async loadAll() {                         // return every message; ordering, afterId, limit, getMessage(s), describe() come free
    const raw = await readMyFormat(this.path);
    return raw.map((m) => normalizeMessage({ id: m.id, date: m.date, author: { id: m.from_id, name: m.from }, text: m.text, replyToId: m.reply_to_message_id }, { chatId: this.chatId }));
  }
}
export async function createChatDataProvider(options) { return new MyProvider(options); }
```

For very large exports implement the interface directly with streaming instead of `BaseChatDataProvider`.

**b) A file.** Write one `NormalizedMessage` per line to a `.jsonl` file, optionally starting with
`{"_meta":{"title":"ВЯЗЬМА БАРАХОЛКА","chatId":"vyazma-baraholka"}}`, and use `CHAT_DATA_PROVIDER=jsonl CHAT_DATA_PATH=...`.

**c) Telegram export module.** `CHAT_DATA_PROVIDER=telegram-export CHAT_DATA_PATH=result.json` reads Telegram Desktop's
export directly: this is the module that processes the raw Telegram data (streaming reader, full field mapping,
diagnostics). See `TELEGRAM_MODULE.md`. Implement `ChatDataProvider` yourself (a) or (b) only if you need something else.

## 4. Check your provider

```powershell
cd node-backend
$env:CHAT_DATA_PROVIDER="module"; $env:CHAT_DATA_MODULE="C:\path\provider.mjs"
npm run check:chat-data
```

It loads the provider like the service does, validates every message (types, ISO dates, string ids, order, duplicate
ids, reply links, `getMessage` round trip, `afterId` resume) and prints what cleaning and chunking will make of the data.
Exit code 1 means the contract is broken, with the first problems listed.

For tests use `InMemoryChatDataProvider({ messages })` (or `MockChatDataProvider`) — both live in
`src/ai/data` and need no files.

## 5. What the project builds from it: `ChatChunk`

Created by the project (not by you) unless `providesChunks`:

```ts
interface ChatChunk {
  id: string;            // deterministic: same messages + chunker version -> same id
  chatId: string;
  text: string;          // what is embedded: "2025-01-10\nИван: Продам диван...\nМария (ответ): Цена?\nИван (ответ): 5600"
  messageIds: string[];  // link to the source messages
  messages: { id, author, authorId, date, text, replyToId }[];  // snapshot for verbatim quotes
  startDate: string; endDate: string; authors: string[];
  rootMessageId: string;
  meta: { chunker: "thread-v1", part, parts, chars };
}
```

The vector store keeps this plus `contentHash`, `embeddingModel` and `runId` as the payload of each vector.
