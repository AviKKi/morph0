# Host and chat UX prototype: contact sheet

PROTOTYPE for [#9](https://github.com/AviKKi/morph0/issues/9). Pixel 8 emulator (API 36), NSH v0.7.2, all data fake. The yellow-bordered pill at the bottom is the prototype's variant switcher, not part of any design.

- **A · Chat + drawer**: chat is home; left drawer holds Mini Apps and Conversations; Mini App full screen with a floating *Edit with chat*.
- **B · Bottom tabs**: Chats / Apps / Settings; chat is a pushed page; *Edit with chat* is a sheet over the running Mini App; Stable|Draft switch.
- **C · Launcher + omnibox**: home is Mini App cards plus an *Ask or build…* composer; chat is a card over home; a Mini App splits with its chat.

| Screen | A · Chat + drawer | B · Bottom tabs | C · Launcher + omnibox |
|---|---|---|---|
| **Login (device code)**<br>`login` | <img src="A-login.png" width="220"> | <img src="B-login.png" width="220"> | <img src="C-login.png" width="220"> |
| **Home**<br>`home` | <img src="A-home.png" width="220"> | <img src="B-home.png" width="220"> | <img src="C-home.png" width="220"> |
| **Conversation list**<br>`conversations` | <img src="A-conversations.png" width="220"> | <img src="B-conversations.png" width="220"> | <img src="C-conversations.png" width="220"> |
| **Rename / delete**<br>`conv-actions` | <img src="A-conv-actions.png" width="220"> | <img src="B-conv-actions.png" width="220"> | <img src="C-conv-actions.png" width="220"> |
| **Reply streaming (Stop)**<br>`chat-streaming` | <img src="A-chat-streaming.png" width="220"> | <img src="B-chat-streaming.png" width="220"> | <img src="C-chat-streaming.png" width="220"> |
| **Reply done: table, code, LaTeX, Mini App card**<br>`chat-done` | <img src="A-chat-done.png" width="220"> | <img src="B-chat-done.png" width="220"> | <img src="C-chat-done.png" width="220"> |
| **Tool card, expanded edit_app diff**<br>`tool-diff` | <img src="A-tool-diff.png" width="220"> | <img src="B-tool-diff.png" width="220"> | <img src="C-tool-diff.png" width="220"> |
| **Model + effort picker**<br>`model-picker` | <img src="A-model-picker.png" width="220"> | <img src="B-model-picker.png" width="220"> | <img src="C-model-picker.png" width="220"> |
| **Edit and resend**<br>`edit-resend` | <img src="A-edit-resend.png" width="220"> | <img src="B-edit-resend.png" width="220"> | <img src="C-edit-resend.png" width="220"> |
| **Mid-turn sign-out card**<br>`signin-again` | <img src="A-signin-again.png" width="220"> | <img src="B-signin-again.png" width="220"> | <img src="C-signin-again.png" width="220"> |
| **Mini App launcher**<br>`launcher` | <img src="A-launcher.png" width="220"> | <img src="B-launcher.png" width="220"> | <img src="C-launcher.png" width="220"> |
| **Mini App view + Edit with chat**<br>`miniapp` | <img src="A-miniapp.png" width="220"> | <img src="B-miniapp.png" width="220"> | <img src="C-miniapp.png" width="220"> |
| **Edit with chat**<br>`edit-with-chat` | <img src="A-edit-with-chat.png" width="220"> | <img src="B-edit-with-chat.png" width="220"> | <img src="C-edit-with-chat.png" width="220"> |
| **Draft preview Keep/Discard**<br>`draft` | <img src="A-draft.png" width="220"> | <img src="B-draft.png" width="220"> | <img src="C-draft.png" width="220"> |
| **Crash: Ask Agent to fix**<br>`crash` | <img src="A-crash.png" width="220"> | <img src="B-crash.png" width="220"> | <img src="C-crash.png" width="220"> |
| **Capability prompt (sms.read)**<br>`capability-prompt` | <img src="A-capability-prompt.png" width="220"> | <img src="B-capability-prompt.png" width="220"> | <img src="C-capability-prompt.png" width="220"> |
| **Capability settings**<br>`capability-settings` | <img src="A-capability-settings.png" width="220"> | <img src="B-capability-settings.png" width="220"> | <img src="C-capability-settings.png" width="220"> |
| **Settings / sign out**<br>`settings` | <img src="A-settings.png" width="220"> | <img src="B-settings.png" width="220"> | <img src="C-settings.png" width="220"> |

The in-app screens menu (tap the label in the switcher):

<img src="proto-screens-menu.png" width="220">
