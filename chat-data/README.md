# Telegram chat data

Put the exported chat here (it is mounted read-only into the node-backend container at /app/chat-data):

- `result.json` - Telegram Desktop export (`CHAT_DATA_PROVIDER=telegram-export`, see docs/lab7/TELEGRAM_MODULE.md)
- `chat.jsonl` - NormalizedMessage per line (`CHAT_DATA_PROVIDER=jsonl`)
- `provider.mjs` - a module exporting `createChatDataProvider(options)` (`CHAT_DATA_PROVIDER=module`)

See docs/lab7/DATA_CONTRACT.md and docs/lab7/TELEGRAM_MODULE.md. Real exports are personal data: keep them out of git (this folder is ignored except for this file).
