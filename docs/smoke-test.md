# Telegram Desk — manual smoke test

Run this against a real bot and a real OpenChamber/OpenCode server. Never paste the bot
token into chat; use **Settings → Integrations → Telegram Desk → Bot token**.

## 1. Setup

- [ ] Install the extension, approve the service and the OpenCode read role.
- [ ] Paste the BotFather token into **Bot token**.
- [ ] Open the **Telegram Desk** panel; the bot username and “connected” appear.
- [ ] Create a pairing code, send `/start CODE` in a private chat.
- [ ] The chat appears under **Allowed chats**; the panel shows the real bot status.
- [ ] **Send test message** arrives in the chat.

## 2. Project and session menu

- [ ] Send `/menu`. The bot sends one message with the project list.
- [ ] Pick a project. The same message edits to the project screen with its sessions, the
  current selection and a **New session** button.
- [ ] Pick a session. The message edits back to the project with “Selected …”; the session
  is marked ✅.
- [ ] Send `/status`. It names the current session, its project and busy/waiting sessions
  in that project.
- [ ] Send `/sessions`. It opens the menu at the current project.
- [ ] Press **Clear selection**. `/status` now says “Current session: none” and plain text
  asks for `/menu`.
- [ ] Press `/menu` again and pick a project with no sessions. **New session** is offered.

## 3. New session from the menu

- [ ] In a project, press **New session**. The bot asks for the first message.
- [ ] Reply to that prompt with a task. A new session starts in that project, the menu
  returns to the project screen with a “New session started” notice, and the new session
  is selected.
- [ ] The session appears in OpenChamber under the chosen project with the task as its
  title.
- [ ] A reply to the confirmation message continues the new session.

## 4. Current-session scoping

- [ ] Select session A. Start a turn in session B (another project or another chat in
  OpenChamber). No card or notice about B arrives in Telegram.
- [ ] Start a turn in A with a real user message. The result card arrives.
- [ ] Send a plain message. It goes to A (`/status` shows its turn).
- [ ] Send a voice note. The transcript preview arrives and the text goes to A.
- [ ] Send a photo with a caption. The ack names A.
- [ ] Reply to a card from A. The text reaches A.
- [ ] Change the selection to B. Old open cards from A close with “not the current
  Telegram selection”; new cards come from B.

## 5. Questions and permissions

- [ ] Trigger a single-choice question in the selected session. The card has option
  buttons; pressing one answers and edits the card.
- [ ] Trigger a multi-field form. Buttons/answers collect, Submit appears when complete,
  and the host receives the values.
- [ ] Reply to the form card with a text field value; it is saved and the card updates.
- [ ] Trigger a permission request. **Allow once** continues the turn; **Deny** stops it.
- [ ] Answer the same question in OpenChamber instead. The Telegram card closes with
  “Question answered or closed in OpenChamber.”
- [ ] React 👍 to a yes/no question or permission; it answers. React 🎉 to an ordinary bot
  message; the selected session receives a compact “Пользователь отреагировал …” prompt.

## 6. Turn notices

- [ ] A real user turn's result arrives (rich message when it fits, parts otherwise).
- [ ] A turn started by a Crew chat (`# Crew chat …`), a worker prompt
  (`metadata.openchamber.promptedBy`), a scheduled task or a synthetic message does not
  arrive.
- [ ] A reply that is exactly `NO REPLY` does not arrive.
- [ ] A real user turn failure arrives as a short error card.
- [ ] A reply with `![proof](C:\...\proof.png)` arrives as a photo (or album) with the
  text as caption when it fits.
- [ ] A reply with an `openui-lang` fence arrives as a screenshot; the program text is not
  sent.

## 7. Deletion and restart

- [ ] Delete the selected session in OpenChamber. Its card closes, queued cards are
  dropped, the selection clears and the chat asks for `/menu`.
- [ ] Delete another (not selected) session. The menu no longer lists it; the selection is
  unchanged.
- [ ] Archive the selected session. The selection clears with the archived note.
- [ ] Restart OpenChamber. The selection, the last browsed project and the Telegram offset
  survive; polling resumes and no duplicate cards are sent.
- [ ] An old reply to a deleted session shows the host's “Session not found” instead of
  sending the text to the current selection.

## 8. Panel

- [ ] **Current session** shows the project, session title/id and the selecting chat.
- [ ] The card has no selector and no “lead” wording.
- [ ] Turn notifications `off` suppresses turn results but still delivers questions and
  permissions for the selected session.
- [ ] **Use the integration setting** clears the panel override and the select returns to the
  value in Settings → Integrations.
- [ ] Voice notes shows the sidecar source, route, model and last transcript; Save is disabled
  on an empty URL, Clear is available only for a URL saved in the panel, and both apply on
  the next note without an app restart.
- [ ] Recent events lists delivery `sent`, `queued`, `ignored`, `suppressed` and `failed`;
  only the exceptions carry a badge (sent and received are unlabelled).
- [ ] Removing a paired chat asks for confirmation; a chat that comes from the settings
  allowlist has no remove button and is managed in Settings → Integrations.

## 9. Removed surface

- [ ] `/cc` and `/questions` answer “Unknown command. Try /help.”
- [ ] `/media` and `/notify` answer 404.
- [ ] The integration settings have no **media-token** field.
- [ ] The panel has no Telegram lead card and no Crew wake toggle.
- [ ] No log line or `state.json` contains the bot token.

## 10. Upgrade from 1.18

- [ ] Start 2.1 with a 1.18 `state.json` that has `leadSessionId`.
- [ ] `/status` shows that session as the initial current session.
- [ ] The old fields (`leadSessionId`, `leadSessionTitle`, `leadSetAt`, `leadPaused`) are
  gone from the saved state; the panel shows no lead card.
