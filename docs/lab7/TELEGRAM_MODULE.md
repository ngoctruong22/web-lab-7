# Модуль обработки сырых данных Telegram

Модуль превращает выгрузку Telegram Desktop (`result.json`) в сообщения формата `NormalizedMessage`
(контракт: [`DATA_CONTRACT.md`](DATA_CONTRACT.md)). Остальной проект не видит сырой JSON Telegram, он работает только
с интерфейсом `ChatDataProvider`. Код: `node-backend/src/ai/data/telegram/`.

| Файл | Что делает |
| --- | --- |
| `stream-reader.js` | читает массив `messages` потоком, по одному сообщению, не загружая файл целиком |
| `normalize.js` | одно сырое сообщение → `NormalizedMessage` (текст, сущности, вложения, служебные события, даты) |
| `provider.js` | `TelegramExportProvider`: нормализует все сообщения, ведёт диагностику, понимает выгрузку всего аккаунта |
| `index.js` | экспорт; `createChatDataProvider(options)` для `CHAT_DATA_MODULE` |

## Как получить файл

Telegram Desktop → нужный чат → меню `⋮` → **Export chat history** (или Settings → Advanced → Export Telegram data).
Формат: **Machine-readable JSON**. Медиа можно не выгружать: нужен только текст. Результат — `result.json`.
Положите его в `chat-data/` (папка не попадает в git: это личные данные).

## Подключение

```env
CHAT_DATA_PROVIDER=telegram-export
CHAT_DATA_PATH=/app/chat-data/result.json     # локально: ../chat-data/result.json
TELEGRAM_UTC_OFFSET_MINUTES=180               # часовой пояс выгрузки, см. ниже
```

Перед индексацией проверьте файл:

```bash
cd node-backend
CHAT_DATA_PROVIDER=telegram-export CHAT_DATA_PATH=../chat-data/result.json npm run check:chat-data
```

Скрипт показывает период, число сообщений, предупреждения модуля, что отбросит очистка и сколько получится фрагментов.
Чтобы посмотреть результат глазами или передать данные дальше, выгрузку можно превратить в `.jsonl`:

```bash
npm run telegram:convert -- ../chat-data/result.json ../chat-data/chat.jsonl --utc-offset=180
```

## Что во что превращается

| В выгрузке | В `NormalizedMessage` |
| --- | --- |
| `id`, `from_id`, `reply_to_message_id` | строки (id в Telegram — int64) |
| `date_unixtime` | `date` в UTC (точная). Текстовое `date` — местное время без пояса, используется только если unixtime нет |
| `edited_unixtime` / `edited` | `editedAt` |
| `from` / `from_id` (служебные: `actor` / `actor_id`) | `author`. Удалённый аккаунт (`from: null`) → «Deleted Account» |
| `text_entities` (или старый массив `text`) | `text` — плоский текст. Адрес текстовой ссылки дописывается: «тут (https://…)» |
| `link`, `text_link`, `phone`, `email`, `mention`, `hashtag` | `entities` (`url`, `phone`, `email`, `mention`, `hashtag`) |
| `code`, `pre`, `bot_command`, `cashtag` | `entities` с типом `other` |
| `bold`, `italic`, `underline`, `strikethrough`, `spoiler`, `blockquote` | отбрасываются: это только оформление |
| `photo`, `file` + `media_type` | `attachments`: `photo`, `video`, `voice`, `audio`, `sticker`, `animation`, `document` (неизвестный тип → `other`). Если файл не выгружен («(File not included…)»), `name = null` |
| `poll`, `contact_information`, `location_information` | вложение + строка в `text` вида `[Poll] вопрос — вариант (голоса); …`, чтобы очистка не сочла сообщение пустым |
| `forwarded_from` | `forwardedFrom` |
| `reply_to_message_id` | `replyToId` (ответ на сообщение из другого чата, `reply_to_peer_id`, в ветку не попадает) |
| `type: "service"` | `kind: "service"`, подробности (`action`, `members`, `title`, `message_id`…) в `extra.service` |
| реакции, эмодзи стикера, длительность голосового, репост из канала | `extra` |

Названия `[Poll]`, `[Contact]`, `[Location]` можно заменить (`labels`), а отрисовку отключить (`renderPolls: false` и т. д.).

## Настройки

| Переменная | По умолчанию | Смысл |
| --- | --- | --- |
| `TELEGRAM_UTC_OFFSET_MINUTES` | `0` | смещение местного времени выгрузки от UTC в минутах (Москва `180`, Вьетнам `420`); нужно только сообщениям без `date_unixtime` |
| `TELEGRAM_DATE_SOURCE` | `unixtime` | `date` — доверять текстовой дате и этому смещению |
| `TELEGRAM_STRICT` | `false` | `true` — остановиться на первом сообщении, которое нельзя преобразовать |
| `TELEGRAM_CHAT` | — | для выгрузки всего аккаунта (`chats.list`): имя или id нужного чата |

## Что модуль делает с проблемами

* **Сообщение, которое нельзя преобразовать** (нет id или даты, битый JSON): пропускается, попадает в `skippedExamples`
  диагностики; импорт продолжается. Режим `TELEGRAM_STRICT=true` вместо этого останавливает импорт.
* **Повторяющийся id**: остаётся первое сообщение, остальные пропускаются и считаются.
* **Обрезанный файл**: ошибка «file ends inside the messages array», а не молчаливая потеря хвоста.
* **`date` и `date_unixtime` расходятся больше чем на 15 часов** (реальные часовые пояса — от −12 до +14): в
  диагностике появляется предупреждение `dateMismatch`. Используется `date_unixtime`.
  *Файл-образец из задания содержит именно такое расхождение* (`date` — 2026-12-20, `date_unixtime` — 2025-12-20),
  поэтому на нём предупреждение срабатывает. В настоящей выгрузке оно не должно появляться.
* Ответы на сообщения, которых нет в выгрузке (удалены, старше выгрузки), остаются ссылками и считаются.

Диагностика доступна из `provider.diagnostics()`, в `describe().extra.diagnostics`, в `npm run check:chat-data`
и в `npm run telegram:convert`.

## Большие файлы

Файл читается потоком: в памяти одновременно только один сырой элемент `messages`. Замер на синтетическом файле
168 МБ (300 000 сообщений): поток — пик 124 МБ и 2,0 с, `JSON.parse` целиком — пик 564 МБ и 1,4 с. Нормализованные
сообщения всё равно хранятся в памяти (их использует индексатор), поэтому для чата в миллионы сообщений нужен
построчный `.jsonl` и доработка индексатора, но для типичной барахолки запас большой.

## Что модуль не делает

* Не читает содержимое картинок, голосовых и файлов (нет OCR и распознавания речи): только подпись и метаданные.
* В выгрузке нет `@username` автора и истории правок: есть только `from`, `from_id` и дата последней правки.
* Не удаляет персональные данные: телефоны из объявлений нужны для ответов вроде «как связаться с продавцом».
  Файл `result.json` — личные данные, не коммитьте его.
* Очистку (служебные, пустые, шум, повторы) и разбиение на фрагменты делает проект, а не этот модуль.

## Тесты

`node-backend/test/ai/telegram-module.test.js` (21 тест) на файле-образце `test/fixtures/telegram-chat-sample.json`:
соответствие контракту каждого сообщения, текст и сущности, вложения, опрос и геопозиция, служебные события, даты и
смещение, нестандартные случаи (удалённый аккаунт, старый формат текста, медиа не выгружено, ответ в другой чат,
int64), потоковое чтение при каждом размере блока от 1 байта, «хитрые» скобки/кавычки/эмодзи, битый и обрезанный файл,
файл на 40 000 сообщений, выгрузка аккаунта, дубли id, подключение через конфигурацию и `CHAT_DATA_MODULE`,
цепочка «выгрузка → очистка → чанки → индексация → вопрос с источником» и скрипт-конвертер.
