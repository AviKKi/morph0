# NSH renders both the Host UI and Mini Apps

The Host's own UI (chat, Conversation list, login, Mini App launcher) is TSX on NSH, the same stack that renders Mini Apps. We chose this over Jetpack Compose for the Host, accepting the risk that ChatGPT-grade chat polish (IME, long lists, streaming markdown) is unproven in NSH on Android, so that a single UI stack exists and the Host UI can later become Agent-editable. The Renderer stays behind a seam so HTML/JS can be tried later.
