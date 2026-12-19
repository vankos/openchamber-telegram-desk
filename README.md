# Telegram Desk for OpenChamber

Two-way Telegram control for OpenCode sessions with a **project → session** menu. Choose a
project in Telegram, then pick an existing top-level session or create a new one; plain
messages, voice notes, photos, questions, permissions and turn notices then use that one
session. Replying to any bot card still routes to the session the card belongs to.

Status: v2.1.0. The design is in [`docs/design.md`](docs/design.md); the real-token
checklist is in [`docs/smoke-test.md`](docs/smoke-test.md). The suite has 281 tests.

## What you get

- **Project and session menu.** `/menu` lists the projects OpenCode knows. Pick a project,
  then a session in it or **New session**. Selecting a session binds it as the current
  session; the menu marks it with ✅ and offers **Clear selection**.
- **New sessions from the menu.** **New session** asks for the first message in a reply,
  creates the session in the chosen project (project id and directory), selects it and
  sends the task.
- **One current session.** Only the selected session's `question-asked`,
  `permission-asked`, `turn-finished` and `turn-failed` events reach Telegram. Every other
  session event is recorded as ignored and creates no cards, refs, forms or queued
  messages. Question cards go to the chat that made the selection.
- **Question cards.** A `question-asked` form becomes a message with option buttons. Single
  choice questions answer on the first press; multi-field forms collect answers and show a
  Submit button. Text, number, boolean and multiselect fields are supported.
- **Answered in OpenChamber.** A question or permission card closes with the note
  “Question answered or closed in OpenChamber.” when that session starts, finishes or fails
  a turn, or on startup when `sessions.status` is not `waiting`. Startup keeps the cards on
  `waiting`; a failed host call keeps them instead of guessing.
- **Permission cards.** `Allow once` and `Deny` only. “Always allow” stays a click in
  OpenChamber on purpose.
- **Emoji reactions.** A 👍, ✅, ❤️ or 👌 reaction on a permission card or on a question
  with exactly one clear yes/no field answers it like the matching button; 👎 or ❌ says
  no, and the card is edited to show the answer. Every other reaction (another emoji,
  three or more options, unclear labels, a closed card, a menu or an ordinary bot message)
  is forwarded once to the selected session as a compact prompt. Only the active chat and
  an allowlisted user are accepted.
- **Turn notices.** A finished turn is sent only when it was **started by a real app or
  Telegram user message**. A turn started by a Crew chat (`# Crew chat …`), a worker
  (`metadata.openchamber.promptedBy`), a scheduled task or a system/synthetic message is
  suppressed; `NO REPLY`, empty replies and turn-origin read failures are suppressed too.
  A real user turn's failure still sends a short error card. Finished replies use a Telegram
  rich message when they fit (32k characters) or ordinary parts otherwise. The selected
  session bypasses the per-session and global cooldowns; outbox pacing and 429 handling
  remain. The default mode is `all`; `active` and `off` are kept for the selected session.
- **Reply routing.** Reply to any bot message and the text goes to the session it belongs
  to. Replying to an open question card answers its text field instead. For a normal bot
  message the agent receives `↪ В ответ на: <quoted>` (one line, at most 200 characters),
  a blank line, then the reply; a photo or other message without text uses
  `↪ В ответ на сообщение #<id>`.
- **Voice notes.** Send a voice note in an allowed chat; Telegram Desk downloads it, decodes
  it with ffmpeg and transcribes it with OpenChamber's **local** dictation using the model
  selected in **Settings → Voice** (Whisper, Parakeet, …), or with the GigaAM v3 sidecar
  when a sidecar URL is saved in the panel or `VOICE_STT_URL` is configured. The transcript
  goes to the selected session and is acknowledged with a short preview. No audio is
  written to disk and no external speech service is used. A missing ffmpeg, a missing or
  still-downloading model, silence and timeouts produce a clear reply instead of a crash; a
  sidecar failure falls back to OpenChamber.
- **Voice notes details.** The panel's Voice notes section shows the sidecar health (up/down or
  not configured), where the URL comes from (saved here, `VOICE_STT_URL`, or the default
  `http://127.0.0.1:8077`), the active route and model, and the last transcript with its time,
  model/target and duration. The URL field holds the saved or environment URL. The section is
  collapsed until opened, unless a configured sidecar is down. The last transcript is kept in
  memory only, capped at 1,000 characters and cleared on restart.
- **Photo messages.** A photo or image document in an allowed chat is stored in a bounded
  temp file under the service data dir and sent to the selected session as a real image
  attachment through OpenChamber's app prompt API, with the caption or a short default.
  Album items are sent individually with an album note; a missing selection gets a clear
  reply. The image is never flattened into a text path.
- **Photos in replies.** An explicit `![alt](path)` or `<img src>` in the selected session's
  final reply is sent as a Telegram photo (2–10 as one album, more split into albums of
  ten), with the reply text as the caption when it fits 1,024 characters and as a separate
  message otherwise. Local files are limited to 10 MB JPEG/PNG under the temp opencode
  folder, the Projects folder or the session's own directory; https URLs are accepted.
  Missing or invalid embeds stay as one short “image not sent” line and never fail the turn.
- **Work view.** `/status` shows the current session, its project and the busy/waiting
  sessions in that project. `/sessions` opens the menu at the current project. The command
  surface is user-initiated and never creates session-event cards.
- **Session cleanup.** A session deleted in OpenChamber disappears from the menu
  immediately. If it was the selected session, its open cards close, its queued cards are
  dropped, the selection clears and the chat is asked to choose another one with `/menu`.
  An old reply still resolves to that session so the host's “Session not found” answer is
  shown instead of sending the text elsewhere.
- **Pairing and allowlist.** A short-lived code from the panel pairs a private chat. A
  numeric allowlist in the integration settings is the second way in.
- **Persistence.** Message/request mappings, the current selection, the last browsed
  project, the Telegram offset, the allowlist and the outbox live in
  `OPENCHAMBER_SERVICE_DATA_DIR` and survive restarts. A state file from 1.18 keeps its old
  lead as the initial selection, so an upgrade is seamless.

## Requirements

- OpenChamber **2.7.0 or newer** (web, desktop, or a server with connected clients).
- An OpenCode server managed by that OpenChamber instance.
- For voice notes: **ffmpeg** on the `PATH` of the machine running OpenChamber (or set
  `FFMPEG_PATH`), and either a local dictation model installed in **OpenChamber Settings →
  Voice** (`/api/dictation/status` must answer `available: true`) or the optional GigaAM v3
  sidecar at a loopback URL. Voice notes stay local; no speech key is needed.
- A Telegram bot from [@BotFather](https://t.me/BotFather).
- The extension is installed on the **server** that runs OpenChamber. VS Code does not load
  OpenChamber extensions. Mobile clients can open the panel and use the bot, but they do
  not spawn the background service.

No Chamber Control installation is required. The `/cc` menu, the Telegram lead, the
lead-only media token and the Crew wake toggle were removed in 2.1.0.

## Install

1. Open **Settings → Extensions → Add** and choose this folder
   (`openchamber-telegram-desk`).
2. Approve the extension. The approval dialog lists the local service, network access,
   transcripts, session control, session answers and OpenCode reads. The service has the
   user's full access, as the dialog says; it runs on the OpenChamber server.
3. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
4. Open **Settings → Integrations → Telegram Desk**, expand the card and paste the token
   into **“Bot token”**. Click outside the field to save.
   - **Do not use the “API token” field or the Connect button.** OpenChamber's manifest
     requires an integration auth kind, but Telegram bot tokens are not HTTP bearer
     tokens, so that field cannot work. It is a schema limitation of the SDK, not a second
     setting. The extension card may read “Not connected” even when the bot works; the
     Telegram Desk panel shows the real status.
   - Optionally fill **Allowed Telegram chat IDs (advanced, comma-separated)** with numeric
     IDs separated by commas. This is an alternative or addition to pairing.
   - Optionally set **Default turn notifications** to `all` (default), `active` or `off`.
5. Open the **Telegram Desk** rail panel. Once the service reads the token it shows the bot
   username and “connected”.
6. Click **Create pairing code**, then send `/start CODE` (for example
   `/start ABCD-2345`) to the bot in a **private chat**. The code works once and expires in
   10 minutes.
7. Send `/menu`, choose a project and a session (or **New session**).
8. Click **Send test message** to check the path end to end.

The bot token is stored by OpenChamber as a `secret` integration setting. The service reads
it through `readSettings`; the panel never receives it, and it is never written to the
service state file. OpenChamber 2.8 writes integration settings to
`%USERPROFILE%\.config\openchamber\guest-auth.json` in plain text — treat that folder as a
secret and do not sync or commit it.

## Commands

| Command | What it does |
|---|---|
| `/start [code]` | Pair a private chat, or explain how to pair |
| `/menu` | Open the project picker; pick a project, then a session or **New session** |
| `/projects` | Alias for `/menu` |
| `/sessions` | Open the menu at the current session's project |
| `/status` | Current session, its project and busy/waiting sessions there |
| `/new <task>` | Create a session in the current (or last browsed) project, send the task and select it |
| `/help` | The command list |
| `/unpair` | Remove this chat from the paired list (the settings allowlist can still allow it) |
| Plain text (no command, not a reply) | Send it to the selected session with `sessions.send`; without a selection, a hint to use `/menu` |
| Voice note | Transcribe it with OpenChamber local dictation and send the transcript to the selected session |
| Photo / image document | Store a bounded temp file and send it to the selected session as an image attachment through the app prompt API |
| Reply to a bot message | Send the text to that message's session, or answer an open form field; ordinary replies carry `↪ В ответ на: <quote>` (≤200 chars) or `↪ В ответ на сообщение #id` when the target has no text |

`/new <task>` starts a session with the current selection's project id and directory, or
the last project opened in the menu if nothing is selected. OpenChamber 2.8 or newer is
required. If no project is known yet, the command asks to open one with `/menu` first. The
confirmation shows the new session id and project and is routed to that session, so a reply
continues it. A session started this way counts as Telegram activity for the `active`
notification mode.

The panel's notification mode is an override stored in service state; the `Default turn
notifications` field in Settings → Integrations is the default used before the panel sets
one. The panel says whether the current value is set here or comes from the integration
setting; **Use the integration setting** clears the override. `/new`, `/status` and
`/sessions` work from any allowed chat. Event cards
for the selected session go to the **chat that selected it**. Before a session is selected
no event cards are delivered; the primary chat (the first paired chat, or the first ID in
the settings allowlist) is only the fallback for system notices. The panel shows the
current choice.

## Current session

The panel's **Current session** card is read-only. The choice is made in Telegram:

1. `/menu` → projects.
2. Pick a project. The project screen lists top-level sessions with their status and open
   answer counts, plus **New session**.
3. Pick a session. Its title, id, status and project are stored in service state, and the
   menu marks it ✅.
4. **Clear selection** on a project or the project list stops delivery until another session
   is chosen.

While a session is selected:

- only its `question-asked`, `permission-asked`, `turn-finished` and `turn-failed` events
  are delivered; other sessions increment `stats.ignored` and create no cards, refs, forms,
  permissions or queued messages;
- the selected session's turn notices bypass the per-session and global notification
  cooldowns; outbox pacing and Telegram 429 handling still apply;
- plain text, transcribed voice notes and photos go to it;
- a reply to any bot message still goes to the message's session, so old cards and replies
  keep working;
- `/status` shows the selected project's work; plain text and replies use the selected
  session.

Deleting or archiving the selected session drops its queued cards, closes its open cards,
clears the selection and sends the chat a `/menu` hint. Nothing is selected automatically.

## Voice notes

A voice note in an allowed chat is transcribed on the OpenChamber machine and sent to the
selected session. The path stays local:

1. `getFile` and download the OGG/Opus into memory (20 MB cap; nothing is written to disk).
   A transient failure (network, timeout, 429 or 5xx) is retried two more times with
   exponential backoff, and a 429 waits for Telegram's `Retry-After`; a 4xx, an invalid
   path, a missing token and an oversized file are final.
2. `ffmpeg` decodes it from stdin to PCM16 mono 16 kHz on stdout.
3. Choose the dictation target:
   - **OpenChamber (default).** Read `sttLocalModel` from `GET /api/config/settings`, request
     `/api/dictation/status?provider=local&localModel=<selected>`, and stream PCM to
     OpenChamber's `/api/dictation/ws` with the same model. The model selected in
     **Settings → Voice** now applies to Telegram voice notes (Whisper, Parakeet, or another
     installed local model).
   - **GigaAM v3 sidecar.** Save its URL in the panel's Voice notes section (or set
     `VOICE_STT_URL=http://127.0.0.1:8077`); both the status request and the WebSocket go to
     the sidecar. Its status supplies `activeModel: gigaam-v3-e2e-rnnt`. If the sidecar is
     unreachable or has no model, the note falls back to the OpenChamber target above so it
     still transcribes.
4. The final transcript goes through `sessions.send` to the selected session; the bot
   replies `🎤 Transcribed: “…” / ✅ Sent to …`.

The status gate runs before the download, so a model that is still downloading produces a
short reply (`still downloading (N%)`) and no Telegram file is fetched. A missing model says
to install one in **Settings → Voice**; a failed download, a missing ffmpeg, a decode error,
silence and a timeout each get their own clear reply. Nothing is sent and the process never
crashes. Without a selection the bot asks to choose one first. A failed Telegram download
replies `Could not download the voice note from Telegram. Try again.` and keeps the type
fallback; the service log records its code, HTTP status, transient flag and a redacted
description, never the bot token.

The GigaAM v3 sidecar is a separate local ONNX service (no PyTorch) in the
`openchamber-voice` repository. It understands OGG/Opus, WAV and PCM16 on the same
dictation protocol. Keep it on loopback; it has no authentication. The URL is resolved in
this order: the URL saved in the panel (stored in the extension state, so it survives
restarts), then `VOICE_STT_URL`, then the default `http://127.0.0.1:8077`. Saving or clearing
it applies on the next request; no app relaunch is needed. Without a saved or env URL,
OpenChamber remains the target.

## Photos

A photo or image document in an allowed chat is downloaded (10 MB photo / 20 MB document),
written to `<data dir>/media/<uuid>.<ext>` (0600, pruned after one hour) and sent through
`POST /api/session/<selectedId>/prompt?directory=<dir>` with a `file:` URL (a `data:` URL is
retried once if the app refuses the file URL). The caption rides on the prompt; a missing
selection is a normal reply, never a thrown update. A non-image document is ignored.

An explicit `![alt](path)` or `<img src>` in the selected session's final reply is sent as a
Telegram photo album; local paths are limited to the temp opencode folder, `Documents` or
the session directory, JPEG/PNG by magic bytes, 10 MB each. A refused embed stays one short
line in the text and never fails the turn. `https` images are accepted.

## Security

- **Loopback only.** `server.listen(port, '127.0.0.1')`. No `0.0.0.0`.
- **Bearer everywhere.** Every route, including `/health`, compares
  `Authorization: Bearer <OPENCHAMBER_SERVICE_TOKEN>` in constant time.
- **Allowlist.** A message or callback is processed only when `from.id` or `chat.id` is in
  the effective allowlist (settings + paired IDs). Unauthorized messages are ignored;
  unauthorized callbacks are acknowledged and dropped. A reply to a menu prompt re-checks
  the allowlist at reply time, so a chat unpaired after the prompt appeared cannot run it.
  A reaction is accepted only from the chat that selected the current session and from an
  allowlisted human user; before a selection reactions are ignored.
- **Pairing.** Codes are 8 characters, 10-minute TTL, one use, private chats only, limited
  attempts per chat. A new pairing also sets the primary event chat if none exists.
- **Token isolation.** The bot token lives only in the integration secret setting and
  service memory. It is never written to state, never returned by `/status`, never logged,
  and never accepted by a route. The logger redacts `123456:AA…` patterns and `Bearer`
  values.
- **No lead-only media token.** The `/media` and `/notify` endpoints and the
  `media-token` setting are removed. Markdown images in a session reply are sent through the
  normal outbox; Telegram photos from the user go through the app prompt API.

## Persistence and restarts

State is written atomically to `OPENCHAMBER_SERVICE_DATA_DIR/state.json`. Message routes,
callback refs, forms, permissions, the current selection, the last project, the Telegram
offset and the outbox survive a restart. The outbox replays undelivered cards. A small
at-most-once window exists if the process dies after Telegram accepted a send but before the
outbox item was removed; the message may repeat.

## Limitations

- `callback_data` is limited to **64 bytes**; buttons carry a short random ref and the screen
  state lives in `state.json`.
- No `listSessions` in `sessionControl`; the service uses the separately approved `opencode`
  role. If that grant is missing, it falls back to sessions observed in events.
- `sessions.start` needs a directory; the menu passes the chosen project's canonical
  directory, and `/new` uses the current or last browsed project.
- A `question-asked` page cannot be answered by a service; the bot sends a notice and a
  reply goes through `sessions.send`, which closes the page and delivers the text.
- Session events are delivered **at most once** with a 10 s timeout; the outbox answers the
  event endpoint immediately and survives restarts.
- The panel cannot change the selection; it only shows it. Use `/menu` in Telegram.
- A session in an isolated space is not delivered to extensions by the host.

## Development

```
npm install
npm run build:panel   # rebuild panel/main.js from panel/src/main.mjs
npm test              # node --test (281 tests)
npm run check         # manifest and packaged files
npm run smoke:telegram
```

- `service/app.js` wires the service, routes and Telegram updates.
- `service/lib/workspace.js` merges OpenCode projects/sessions with the event registry and
  attaches live status.
- `service/lib/menu.js` is the project/session inline menu.
- `service/lib/session-events.js` is the event gate and the question/permission/turn cards.
- `service/lib/commands.js` is the command/reply/voice/photo surface.
- `service/lib/store.js` persists everything (including the selection and last project).
- `panel/` shows connection, pairing, the read-only current session, notifications, voice
  and recent events.

The manifest still declares `contributes.sessionEvents` (all eight events with content),
`contributes.sessionControl` (`content`, `answers`) and the `opencode` service role. The
OpenCode role also allows `GET /api/project`; when an older host does not expose it, the
menu derives projects from session directories.
