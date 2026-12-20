# Архитектура ЛР №7

## Общая схема

```mermaid
flowchart LR
  subgraph Browser["Браузер (Angular / Analog, SSR)"]
    RagPage["Страница /rag"]
    Chat["Чат-панель справа<br/>(агент Stupid)"]
    PG["Playground /playground<br/>парсер сцены + SVG/WAAPI"]
    Sock["RagSocket<br/>WebSocket + polling"]
  end

  subgraph Edge["nginx / Nitro proxy"]
    Route["/api/rag, /api/assistant,<br/>/api/playground, /ws/ → Node<br/>остальное /api → Java"]
  end

  subgraph Node["Node.js-сервис (ЛР6 + ЛР7)"]
    Auth["IdentityVerifier<br/>токен → Java /api/auth/identity"]
    Routes["HTTP: REST + SSE"]
    Hub["WebSocket hub /ws/rag"]
    Asst["AssistantService<br/>история · команды · tool loop"]
    Tools["Инструменты LLM (read-only)<br/>students_* · telegram_search_ads · whoami"]
    RAG["RagService<br/>поиск · ответ · проверка цитат"]
    Queue["JobQueue (очередь + воркер)"]
    Pipe["IndexingPipeline<br/>load → clean → chunk → embed → store"]
    PGs["PlaygroundService<br/>схема · шаблоны · one-shot"]
    Hist[("История диалогов<br/>JSON на пользователя")]
  end

  subgraph Data["Интерфейс данных"]
    Prov["ChatDataProvider<br/>(модуль обработки Telegram / jsonl / mock)"]
  end

  Java["Java Spring Boot<br/>студенты, JWT"]
  VS[("Векторное хранилище<br/>Qdrant | local")]
  LLM["Ollama: qwen2.5 + bge-m3"]

  RagPage & Chat & PG -->|"Bearer access token"| Route --> Routes
  Sock <-->|"auth первым сообщением"| Route <--> Hub
  Routes --> Auth --> Java
  Routes --> Asst --> Tools -->|"тот же токен"| Java
  Tools --> RAG
  Asst --> RAG
  Asst --> PGs
  Asst --> Hist
  Routes --> Queue --> Pipe
  Queue -. "update" .-> Hub
  Pipe --> Prov
  Pipe -->|"эмбеддинги"| LLM
  Pipe --> VS
  RAG --> VS
  RAG --> LLM
  Asst --> LLM
  PGs --> LLM
```

Что связывает RAG-модуль с остальным:

* **фронтенд** — REST (`/api/rag/*`), SSE чата (`/api/assistant/chat`), WebSocket `/ws/rag`; везде токен пользователя;
* **очередь** — `POST /api/rag/index` ставит задачу и сразу возвращает её id; единственный воркер выполняет конвейер, каждое изменение уходит в хаб WebSocket;
* **хранилище** — `LocalVectorStore` или `QdrantVectorStore` за одним интерфейсом;
* **LLM** — `OllamaProvider` (чат, вызов функций, JSON-режим) и `OllamaEmbedder`; для офлайн-проверок есть `MockProvider` и `HashingEmbedder`;
* **данные** — только через `ChatDataProvider`.

## Индексация (фон)

```mermaid
sequenceDiagram
  participant UI as Страница RAG
  participant API as POST /api/rag/index
  participant Q as JobQueue
  participant P as IndexingPipeline
  participant WS as WebSocket hub
  UI->>API: Bearer admin-token
  API->>Q: enqueue({mode})
  API-->>UI: 202 { jobId }
  Q->>P: run(job) (воркер)
  loop этапы и пачки
    P-->>Q: onProgress(stage, processedChunks/totalChunks)
    Q-->>WS: update (не чаще раза в 120 мс)
    WS-->>UI: job.progress { id, stage, progress }
  end
  P-->>Q: result | ошибка (stage, message)
  Q-->>WS: completed | failed
```

Этапы: `loading → cleaning → chunking → embedding → finalizing`. Конвейер **идемпотентен**: id чанка выводится из id его сообщений, `contentHash` — из текста и модели. Неизменившиеся чанки не пересчитываются (повторный запуск и возобновление после сбоя дёшевы), устаревшие удаляются только в самом конце, поэтому неудачный запуск не портит рабочий индекс. Смена модели эмбеддингов (другая размерность) пересоздаёт индекс. Статусы задач сохраняются в `jobs.json`; задача, которую прервал рестарт, помечается `failed` с понятным текстом.

## Запрос к RAG

```mermaid
sequenceDiagram
  participant UI
  participant R as RagService
  participant E as Embedder
  participant S as VectorStore
  participant L as LLM
  UI->>R: question
  R->>E: embed(question)
  R->>S: search(vector, limit)
  R->>R: selectContext (порог, отсечка от лучшего, topK, бюджет символов)
  alt ничего релевантного
    R-->>UI: status none, LLM не вызывается
  else
    R->>L: фрагменты [msg id | дата | автор] + вопрос, формат JSON
    L-->>R: {status, answer, missing, sources:[{id, quote}]}
    R->>R: verifyAnswer: id должен быть среди показанных сообщений; цитата дословно в сообщении
    R-->>UI: full | partial (+missing) | none | unverified, sources, trace
  end
```

## Решения и обоснования

**Чанкинг по ветке ответов (`thread-v1`).** В барахолке смысловая единица — объявление вместе с тем, что под ним ответили («Цена?» → «5600», «Продано»). Окно фиксированного размера режет объявление от цены или склеивает два чужих объявления; тогда вопрос про один товар достаёт цену другого. Алгоритм: ветка по `replyToId` = один чанк; подряд идущие сообщения одного автора в пределах 3 минут (фото-подпись + вторая часть объявления) склеиваются; ветка длиннее `CHUNK_MAX_CHARS` (900) режется по границам сообщений, каждая часть повторяет корневое объявление и перекрывается на одно сообщение с предыдущей. В текст чанка входит дата и «Автор: текст»; ответы помечены.

**Эмбеддинги `bge-m3`.** Мультиязычная модель (русский — один из основных языков), 1024 измерения, плотные векторы, не требует префиксов `query:`/`passage:` (в отличие от e5). Работает локально через Ollama, поэтому нужен один сервис вместо отдельного Python-процесса с Sentence Transformers. Единственный минус — размер (~1,2 ГБ).

**Хранилище.** Qdrant в Docker (быстрый ANN, фильтры по payload, `runId` для «удалить устаревшее»); `LocalVectorStore` — точный перебор косинуса в памяти с файловой персистентностью: для десятков тысяч фрагментов это десятки миллисекунд, а сервера не нужно. Интерфейс один, переключение — `VECTOR_STORE`.

**Ответ только по найденному.** Модель отвечает JSON-ом (`status`, `answer`, `missing`, `sources`). `partial` — часть подтверждена, в `missing` сказано, чего нет в сообщениях; `none` — подтверждения нет. Сервер не верит модели на слово: источник без реального сообщения в контексте отбрасывается, ответ без единого валидного источника превращается в `none`, цитата проверяется на дословность.

**Инструменты LLM — только чтение, с токеном пользователя.** Подробности в [README.md](README.md#безопасность).

**История — на Node.js-сервере.** Именно он собирает промпт и вызывает модель; один файл на пользователя, имя файла — хэш имени, полученного от Java. Playground в историю не попадает и вызывается с чистым контекстом (только системный промпт и один запрос), чтобы неудачные попытки не «заражали» модель.

**Resize без лагов.** Каждое изменение ширины перекладывает всю страницу. Во время перетаскивания CSS-переменная `--chat-width` пишется через `rafThrottle` (не чаще одного раза за кадр, с последним значением), сигнал и `localStorage` обновляются в конце жеста (`throttle` 300 мс для сохранения), события `window.resize` ограничены `throttle` 120 мс. Панель имеет `contain: layout paint style`, пока идёт жест — `pointer-events: none` у страницы.
