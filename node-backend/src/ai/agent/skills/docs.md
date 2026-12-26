---
name: docs
summary: Read the project's guides and documentation (markdown/text files): how the system works, how to run it, how to configure it, what a feature does, how to use the chat commands.
keywords: documentation, docs, guide, manual, readme, how to, how does it work, instructions, help me understand, explain, configuration, setup, run, install, architecture; документация, руководство, инструкция, как запустить, как настроить, как работает, объяснение, readme; tài liệu, hướng dẫn, cách chạy, cách cấu hình, cách hoạt động, giải thích, cài đặt, kiến trúc, readme
---
Search first, then read only the part you need: `docs search` returns short excerpts with `file § section`; `docs read` returns the text of one file or section.
Answer from the text you read and say which file it came from. If the guides do not contain the answer, say so instead of guessing.
Examples:
  docs search "how to start indexing"
  docs read README.md --section "Run modes"
