# Morph0

An Android app where a chat **Agent** builds and edits **Mini Apps** that live inside it.

## Language

**Host**:
The installed Morph0 Android app, including its own chat UI. Trusted code shipped in the APK; the **Agent** can never change it.
_Avoid_: shell, launcher

**Mini App**:
A small app the **Agent** creates and edits, which lives and runs inside the **Host**, isolated from other Mini Apps, with its own data.
_Avoid_: app module, generated app, child app

**Agent**:
The LLM-driven loop behind the chat that answers the user and uses tools, including tools that create and edit **Mini Apps**.

**Conversation**:
One chat thread between the user and the **Agent**. Any Conversation can create or edit any **Mini App**.
_Avoid_: session, thread

**Renderer**:
The interchangeable part of the **Host** that turns code into what's on screen. v1 uses NSH; others (e.g. HTML/JS) may replace it.
_Avoid_: GPUI (a different framework, not used here)

**Bridge**:
The API through which **Mini App** code reaches native device features, the same regardless of **Renderer**.

**Capability**:
A named device feature a **Mini App** declares and the **Bridge** gates (`storage`, `network`, `sms.read`, `sensors`, `location`). The user grants or revokes each one per **Mini App**, at any time.
_Avoid_: permission (reserved for Android's own permissions)

**Stable**:
The version of a **Mini App** the user runs.

**Draft**:
A **Mini App**'s in-progress edit, which the **Agent** iterates on until it either replaces **Stable** or is thrown away.
_Avoid_: revision, version history

**Draft data**:
A copy of a **Mini App**'s data, taken when its **Draft** starts, that the Draft reads and writes instead of the real data. Thrown away when the Draft is kept or discarded.
_Avoid_: sandbox, test data
