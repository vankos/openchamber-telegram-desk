# Telegram Desk for OpenChamber

Two-way Telegram control for OpenCode sessions. Questions and permission requests arrive as
Telegram cards with buttons; the answer goes back to the session that asked. A small command
surface covers `/new`, `/status`, `/sessions`, `/digest`, `/questions`, and replying to any bot message
sends the text to its session. Plain text goes to the bound lead, and a
Telegram voice note is transcribed locally and sent to the lead the same way. Pick one
**Telegram lead** session for questions, permissions and user-answer results. Telegram gets
only **started**, **result** and **question** messages; other assistant replies, Crew-chat
turns, `NO REPLY` and technical/progress traffic stay in the app. The lead's token-gated
`/media` and `/notify` calls are the explicit exception, with the same-user worker residual
documented in **Security**; `/cc` opens an inline **Chamber Control** menu for Now, Questions,
Crew, Pulse and Lead.

Status: v1.17.0. The design and the SDK constraints are in
[`docs/design.md`](docs/design.md). The real-token checklist is in
[`docs/smoke-test.md`](docs/smoke-test.md). The lead's mockup-approval workflow is in
[`docs/mockup-approval.md`](docs/mockup-approval.md). The suite has 357 tests.

Upgrading from 1.2.x asks for one re-approval in **Settings → Extensions**: the event
subscription now includes `session-archived` (and `session-deleted` since 1.2.1), and
OpenChamber treats a changed subscription scope as a new approval. No new capability is
requested.

## What you get

- **One Telegram lead.** Choose a session in the panel's **Telegram lead** card. Only that
  session's questions, permissions and real-user-started turn results/failures reach
  Telegram; Crew-chat and worker-started turns are suppressed, and every other session is
  counted as ignored and sends nothing. Commands and replies target the lead,
  `/new` is blocked, and the binding survives restarts. If the lead is deleted or archived,
  delivery pauses and the primary chat asks for a new lead; nothing is selected automatically.
  On startup the service also re-checks a persisted lead against OpenCode and the host, so a
  deletion or archival missed while the service was down clears the binding instead of
  leaving it stale.
  With no lead, the notification mode applies to every session, as before.
- **Question cards.** A `question-asked` form becomes a message with option buttons. Single
  choice questions answer on the first press; multi-field forms collect answers and show a
  Submit button. Text, number, boolean and multiselect fields are supported.
- **Answered in OpenChamber.** A question or permission card closes with the note
  “Question answered or closed in OpenChamber.” when that session starts, finishes or fails
  a turn, or on startup when `sessions.status` is not `waiting`. Startup keeps the cards on
  `waiting`; a failed host call keeps them instead of guessing. Queued cards for the closed
  form are dropped, and the Telegram message is edited to the dismissed state.
- **Permission cards.** `Allow once` and `Deny` only. “Always allow” stays a click in
  OpenChamber on purpose.
- **Emoji reactions.** A 👍, ✅, ❤️ or 👌 reaction on a permission card or on a question
  with exactly one clear yes/no field answers it like the matching button; 👎 or ❌ says
  no, and the card is edited to show the answer. Every other reaction (another emoji,
  three or more options, unclear labels, a closed card, a menu or an ordinary bot message)
  is forwarded once to the bound lead as a compact prompt. Removing a reaction and
  duplicate updates are ignored; custom emoji are forwarded but never answer. Only the
  primary chat and an allowlisted user are accepted.
- **Turn notices.** A finished turn is sent only when it was **started by a real app or
  Telegram user message**. A turn started by a Crew chat (`# Crew chat …`), a worker
  (`metadata.openchamber.promptedBy`), a scheduled task or a system/synthetic message is
  suppressed; `NO REPLY`, empty replies and turn-origin read failures are suppressed too.
  A real user turn's failure still sends a short error card. Finished replies use a Telegram
  rich message when they fit (32k characters) or ordinary parts otherwise. The bot adds no
  reply-hint footer; replying to a notice continues its session. Per-session/global cooldowns
  apply without a lead; a bound lead bypasses them, while outbox pacing and 429 handling
  remain. The default mode is `all`; `active` hears only recently active sessions, `off` is
  silent.
- **Typed lead notifications.** `POST /notify` (and `scripts/notify.mjs`) send a lead-only
  `type: started | result | question` with text and optional images. `/notify` rejects a
  request without the bound lead `sessionId` (`NOTIFY_LEAD_ONLY`/`NOTIFY_NO_LEAD`);
  `scripts/notify.mjs` takes it from `OPENCODE_SESSION_ID` or `--session`. `requestId` makes
  a successful retry idempotent, including after a service restart; a Telegram busy/error
  response can be retried with the same id.
  Typed `question` is a text notification; the interactive question and permission cards
  still come from the normal `question-asked`/`permission-asked` path.
- **Reply routing.** Reply to any bot message and the text goes to the session it belongs
  to. Replying to an open question card answers its text field instead. For a normal bot
  message the agent receives `↪ В ответ на: <quoted>` (one line, at most 200 characters),
  a blank line, then the reply; a photo or other message without text uses
  `↪ В ответ на сообщение #<id>`.
- **Voice notes.** Send a voice note in an allowed chat; Telegram Desk downloads it, decodes
  it with ffmpeg and transcribes it with OpenChamber's **local** dictation using the model
  selected in **Settings → Voice** (Whisper, Parakeet, …), or with the GigaAM v3 sidecar
  when a sidecar URL is saved in the panel or `VOICE_STT_URL` is configured. The transcript
  goes to the bound lead and is acknowledged with a short preview. No audio is written to
  disk and no external speech service is used. A missing ffmpeg, a missing or still-downloading model, silence and
  timeouts produce a clear reply instead of a crash; a sidecar failure falls back to
  OpenChamber.
- **Voice / STT status.** The panel shows the sidecar health (the saved URL, `VOICE_STT_URL`,
  or the default `http://127.0.0.1:8077`), where that URL comes from, its model, uptime or
  down reason, the active target (GigaAM sidecar or OpenChamber local) and model, plus the
  last transcript with its time, model/target and duration. The last transcript is kept in
  memory only, capped at 1,000 characters and cleared on restart.
- **Photo messages.** A photo or image document in an allowed chat is stored in a bounded
  temp file under the service data dir and sent to the bound lead as a real image attachment
  through OpenChamber's app prompt API, with the caption or a short default. Album items are
  sent individually with an album note; a missing lead gets a clear reply. The image is never
  flattened into a text path.
- **Photos in lead replies.** An explicit `![alt](path)` or `<img src>` in the lead's final
  reply is sent as a Telegram photo (2–10 as one album, more split into albums of ten), with
  the reply text as the caption when it fits 1,024 characters and as a separate message
  otherwise. Local files are limited to 10 MB JPEG/PNG under the temp opencode folder, the
  Projects folder or the lead's own directory; https URLs are accepted. Missing or invalid
  embeds stay as one short “image not sent” line and never fail the turn.
- **Mockup images before an approval card.** `POST /media` lets the lead send 1–10 local
  screenshots to the bound Telegram chat before asking a question. It requires a lead-only
  token generated in the TD data folder (or a fixed secret in the integration settings); a
  caller without it gets `403`. The token is a shared secret, not caller identity: see
  **Security** for the same-user worker residual risk. JPEG/PNG up to 10 MB go as photos (2–10 as one album);
  larger images and other files go as documents (up to 50 MB each). `caption` rides on the
  first image, `text` follows as a separate message, and a failed file stops the request
  before anything is sent. Local files may live in `%TEMP%`, `%TEMP%\opencode`,
  `Documents`, or the lead session's folder. Question pages and render pages themselves are
  not delivered to Telegram, so the lead sends the images first and then asks the approval
  question. See [`docs/mockup-approval.md`](docs/mockup-approval.md) for the lead workflow.
- **Work view.** `/status` and `/sessions` show what is in progress, not only the lead:
  every Crew worker with its current task, queued tasks and last update, plus other
  busy/waiting OpenCode sessions with IDs. The bound lead is one small header line.
  Chamber Control is optional; without it the commands fall back to the busy/waiting
  session list with a clear note. This is a user-initiated operator view and never
  creates session-event cards.
- **Crew completion wakes.** When Crew tasks finish, Telegram Desk sends one batched
  prompt to the bound Telegram lead session with each task's id, title, `Workers: A, B`,
  outcome, duration and a bounded summary; the lead tells the user in its own words. Failed
  tasks are included. There is no direct chat message from a worker, the watermark prevents
  duplicate wakes across restarts, and a missing lead is silent (Crew keeps the report). The
  **Wake lead on Crew task completion** toggle in the panel (on by default) controls it, and
  `/status` shows the state.
- **Lead Desk.** `/cc` → **Lead** mirrors the selected lead's header-menu digest: title,
  Suggestions, New since your last message and Now, plus Needs you when the lead wrote one.
  Switch between the lead sessions OpenChamber knows, refresh, or open the lead's chat. The
  digest is read-only and is never regenerated with a model.
- **Session cleanup.** A session deleted in OpenChamber disappears from `/sessions`
  immediately, including non-lead sessions while a lead is set or delivery is paused. Its
  open question and permission cards close with a note, queued cards are dropped, and an
  old reply still resolves to that session so the host's “Session not found” answer is
  shown instead of sending the text elsewhere.
- **Commands.** `/new`, `/status`, `/sessions`, `/digest`, `/questions`, `/cc`, `/help`.
- **Chamber Control menu.** `/cc` opens one inline message with **Now**, **Questions**,
  **Crew**, **Pulse** and **Lead**; `/questions` opens the Questions screen directly. It edits that message for
  navigation, has Back / Refresh / Close, and calls the installed Chamber Control service
  through OpenChamber's local guest-service proxy (or that service's loopback runtime when
  the proxy is not available). It degrades to an error card when Chamber Control is absent,
  not ready, or an endpoint fails. Destructive actions (Cancel task, Remove worker, Stop
  turn) require a confirmation view.
- **Pairing and allowlist.** A short-lived code from the panel pairs a private chat. A
  numeric allowlist in the integration settings is the second way in.
- **Persistence.** Message/request mappings, Telegram offset, the allowlist and the outbox
  live in `OPENCHAMBER_SERVICE_DATA_DIR` and survive restarts.

## Requirements

- OpenChamber **2.7.0 or newer** (web, desktop, or a server with connected clients).
- An OpenCode server managed by that OpenChamber instance.
- Optional: **Chamber Control** installed and approved for the `/cc` menu. Without it, `/cc`
  explains that the menu is unavailable and all other commands still work.
- For voice notes: **ffmpeg** on the `PATH` of the machine running OpenChamber (or set
  `FFMPEG_PATH`), and either a local dictation model installed in **OpenChamber Settings →
  Voice** (`/api/dictation/status` must answer `available: true`) or the optional GigaAM v3
  sidecar at a loopback URL. Voice notes stay local; no speech key is needed.
- A Telegram bot from [@BotFather](https://t.me/BotFather).
- The extension is installed on the **server** that runs OpenChamber. VS Code does not load
  OpenChamber extensions. Mobile clients can open the panel and use the bot, but they do
  not spawn the background service.

## Install

1. Open **Settings → Extensions → Add** and choose this folder
   (`openchamber-telegram-desk`).
2. Approve the extension. The approval dialog lists the local service, network access,
   transcripts, session control, session answers and OpenCode reads. The service has the
   user's full access, as the dialog says; it runs on the OpenChamber server.
3. Create a bot with [@BotFather](https://t.me/BotFather) and copy its token.
4. Open **Settings → Integrations → Telegram Desk**, expand the card and paste the token
   into **“Bot token used by the service”**. Click outside the field to save.
   - **Do not use the “API token” field or the Connect button.** OpenChamber's manifest
     requires an integration auth kind, but Telegram bot tokens are not HTTP bearer
     tokens, so that field cannot work. It is a schema limitation of the SDK, not a second
     setting. The extension card may read “Not connected” even when the bot works; the
     Telegram Desk panel shows the real status.
   - Optionally fill **Allowed Telegram user/chat IDs** with numeric IDs separated by
     commas. This is an alternative or addition to pairing.
   - Optionally set **Turn notifications** to `all` (default), `active` or `off`, and leave
     **Wake lead on Crew task completion** on (the default) so the lead is prompted when
     Crew work finishes.
   - The **Lead-only media token** is generated at
     `%USERPROFILE%\.config\openchamber\guest-data\telegram-desk\media-token` on first
     start. Leave the setting empty to use that file; paste a fixed value (20–200 characters
     after trimming, no internal whitespace) to override it. Leading/trailing space is
     trimmed; a short, long, whitespace-only or internal-whitespace value is ignored with a
     warning; `/status.media.tokenSetting` reports `present` and `valid`, never the token.
     A caller without the token gets `403`; a same-user worker with shell access can read the
     setting/file, so keep it out of worker prompts (see **Security**). The token is never
     returned by `/status`, logged or written into a media request body.
5. Open the **Telegram Desk** rail panel. Once the service reads the token it shows the bot
   username and “connected”.
6. Click **Create pairing code**, then send `/start CODE` (for example
   `/start ABCD-2345`) to the bot in a **private chat**. The code works once and expires in
   10 minutes.
7. Click **Send test message** to check the path end to end.

The bot token is stored by OpenChamber as a `secret` integration setting. The service reads
it through `readSettings`; the panel never receives it, and it is never written to the
service state file. OpenChamber 2.8 writes integration settings to
`%USERPROFILE%\.config\openchamber\guest-auth.json` in plain text — treat that folder as a
secret and do not sync or commit it.

## Commands

| Command | What it does |
|---|---|
| `/start [code]` | Pair a private chat, or explain how to pair |
| `/status` | Work view: one lead header line, Crew workers with current and queued tasks, then other busy/waiting sessions |
| `/sessions` | The same work view with numbered session IDs and up to three queued tasks per worker; the lead stays one header line |
| `/new <task>` | Start a new session with `sessions.start` and send the task; blocked when a lead is set |
| Plain text (no command, not a reply) | Send it to the Telegram lead with `sessions.send`; without a lead, a short hint to send a plain message or reply to a bot card |
| Voice note | Transcribe it with OpenChamber local dictation and send the transcript to the Telegram lead; clear fallbacks when local dictation or ffmpeg is unavailable |
| Photo / image document | Store a bounded temp file and send it to the Telegram lead as an image attachment through the app prompt API, with its caption or a default; album items are noted and sent individually |
| `/digest` | Counts, pending answers, and turns since the last digest in this chat |
| `/cc` | Open the inline Chamber Control menu (Now, Questions, Crew, Pulse, Lead) |
| `/questions` | Open the Questions screen: pending questions from the lead, with the existing answer view |
| `/help` | The command list |
| `/unpair` | Remove this chat from the paired list (settings allowlist can still allow it) |
| Reply to a bot message | Send the text to that message's session, or answer an open form field; with a lead, text goes to the lead and other form cards are stale. Ordinary replies carry `↪ В ответ на: <quote>` (≤200 chars) or `↪ В ответ на сообщение #id` when the target has no text |

`/new <task>` starts a session in the project of the most recent top-level session and sends
the task in the same call. OpenChamber 2.8 or newer is required. If no session or project is
known yet, the command asks to open one in OpenChamber first. The confirmation shows the new
session id and project, says “The task was sent.” and is routed to that session, so a reply
continues it. A session started this way counts as Telegram activity for the `active`
notification mode.

The panel's notification mode is an override stored in service state; the `Turn
notifications` field in Settings → Integrations is the default used before the panel sets
one. `/new`, `/status`, `/sessions` and `/digest` work from any allowed chat. Event cards are sent
to the **primary chat** (the first paired chat, or the first ID in the settings allowlist);
the panel shows which chat that is.

**Telegram lead.** The panel card lists sessions from the service's `/sessions` view (the
approved OpenCode read plus the event registry) and binds the chosen one with **Use as
Telegram lead**. The service checks that the session exists and is top-level before saving
`leadSessionId`, its title and `setAt` in state. The active lead is preselected in the picker.
If the list load fails, including a transient host timeout, the card keeps the previous list
and the lead selected, shows a small **Retry sessions** note, and never replaces the panel with
a host-timeout banner; a transient `/status` timeout also keeps the last good snapshot while
the 3-second poll retries. **Set** and **Clear lead** behave as before. While a lead is set:

- only its `question-asked`, `permission-asked`, `turn-finished` and `turn-failed` events
  are delivered; other sessions increment `stats.ignored` and create no cards, refs,
  forms, permissions or queued messages;
- the lead's turn notices bypass the per-session and global notification cooldowns; those
  anti-spam limits still apply when no lead is bound;
- `/status` and `/sessions` are work views: the lead is a small header line, and other
  busy/waiting sessions and Crew work still show; `/digest` targets the lead. `/new`
  explains that the task should be sent as a plain message to the lead; plain text that
  is not a command or a reply, transcribed voice notes and photos go to the lead too;
- `/cc` and its buttons still work because they are user-initiated; they never create
  session-event cards and never bypass lead-only event delivery;
- a reply to any bot message goes to the lead; cards from other sessions close as stale and
  their buttons are never answered.

Deleting or archiving the lead drops its queued cards, clears the binding, pauses delivery
and sends the primary chat a notice to choose a new lead. The pause and the binding both
survive restarts; **Clear lead** in the panel returns to the mode-wide behaviour.

A restart cannot replay a deletion or archival that happened while the service was down.
After loading state, the service probes the persisted lead once. A session present in
OpenCode's active list or resolved by the host keeps the binding. A session returned by
OpenCode's `archived=true` session read is gone for delivery even when the host still
resolves it: the binding is cleared, delivery paused and the primary chat told that it was
archived while the service was offline. If the archived record is absent or unreadable, that
absence alone never clears the lead. Otherwise, only a complete, non-empty active list
without the lead plus a host 404 clears it as deleted. Empty, capped or failed lists and an
unavailable OpenCode or host keep the binding. The binding is re-checked before clearing, so
a lead chosen in the panel while the probe was running wins.

## Voice notes

A voice note in an allowed chat is transcribed on the OpenChamber machine and sent to the
Telegram lead. The path stays local:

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
   - **GigaAM v3 sidecar.** Save its URL in the panel's Voice / STT card (or set
     `VOICE_STT_URL=http://127.0.0.1:8077`); both the status request and the WebSocket go to
     the sidecar. Its status supplies `activeModel: gigaam-v3-e2e-rnnt`. If the sidecar is
     unreachable or has no model, the note falls back to the OpenChamber target above so it
     still transcribes.
4. The final transcript goes through `sessions.send` to the lead; the bot replies
   `🎤 Transcribed: “…” / ✅ Sent to …`.

The status gate runs before the download, so a model that is still downloading produces a
short reply (`still downloading (N%)`) and no Telegram file is fetched. A missing model says
to install one in **Settings → Voice**; a failed download, a missing ffmpeg, a decode error,
silence and a timeout each get their own clear reply. Nothing is sent to the lead and the
process never crashes. Without a lead the bot asks to choose one first. A failed Telegram
download replies `Could not download the voice note from Telegram. Try again.` and keeps the
type fallback; the service log records its code, HTTP status, transient flag and a redacted
description, never the bot token.

The GigaAM v3 sidecar is a separate local ONNX service (no PyTorch) in the
`openchamber-voice` repository. It understands OGG/Opus, WAV and PCM16 on the same
dictation protocol. Keep it on loopback; it has no authentication. The URL is resolved in
this order: the URL saved in the panel (stored in the extension state, so it survives
restarts), then `VOICE_STT_URL`, then the default `http://127.0.0.1:8077`. Saving or clearing
it applies on the next request; no app relaunch is needed. Without a saved or env URL,
OpenChamber remains the target.

**Voice / STT card.** The panel card calls the bearer-protected `GET /voice-status` and
shows the sidecar health (the saved URL, `VOICE_STT_URL`, or the default
`http://127.0.0.1:8077`), where the URL comes from (saved here, env or default), its model
and uptime or down reason, the active target (GigaAM sidecar or OpenChamber local) and
model, and the last transcript with its time, model/target and duration. An unconfigured
sidecar is reported as “not configured” even when the default port answers. The URL field
saves through the bearer-protected `POST /voice-config` (a null `url` clears it) and
`GET /voice-config` returns the same config; the value is stored in the extension state.
The card loads on open, on visibility, every 30 seconds and with **Refresh**. The sidecar
URL and health are local-only; no bot token or secret is returned.

Voice notes and their audio are not written to disk. The last transcript is kept only in
memory for the panel, capped at 1,000 characters, and clears on a service restart. The
settings, dictation status and WebSocket calls are loopback; no external speech service is
used. `FFMPEG_PATH` overrides the ffmpeg binary, and the WebSocket client is the runtime's
global one (Node 22+); an older runtime gets a clear unavailable reply.

## Photos

A photo or image document in an allowed chat is sent to the bound lead as a real image
attachment, not as a file path in text:

1. Pick the largest `message.photo` or an `image/*` document and download it with `getFile`
   (10 MB for photos, 20 MB for documents).
2. Store it with mode `0600` under `<service data dir>/media`; files older than one hour are
   pruned on the next send.
3. Call OpenChamber's local app prompt API:
   `POST /api/session/<leadId>/prompt?directory=<dir>` with
   `files: [{ uri: "file:///…", name: "photo.jpg" }]` and the caption (or
   `Photo from Telegram.` / `Photo from a Telegram album.`). If the app refuses the file
   URL, the same bytes are retried once as a `data:` URL; there is no text-only fallback.
4. Acknowledge with `📷 Photo sent…` / `🖼 Image sent…`. A missing lead gets
   `📷 No Telegram lead`; an app or download failure gets a clear `Photo not sent` reply.

An album's items arrive as separate updates; each is sent with the album note (the first
caption is kept), so a group is never flattened into one text message. Image documents keep
their filename; a non-image document is ignored. The temp file is local and pruned; the app
prompt API is loopback.

## Photos from the lead

The lead's final reply can carry images as explicit embeds. Only `![alt](target)` and
`<img src="target" alt="...">` are considered; the service never scans a folder:

1. **Targets.** An absolute local path is accepted only inside `<OS temp>/opencode`,
   `<home>/Documents/Projects` or the lead session's own directory. The real path is
   checked, the file must be a regular file, at most 10 MB, and JPEG or PNG by its magic
   bytes. Remote targets must be `https://` without credentials. Everything else is
   refused.
2. **Delivery.** One image goes as `sendPhoto`; 2–10 as one `sendMediaGroup` album; more
   than ten split into albums of ten. Every returned message id is mapped to the session,
   so replying to any photo or album item still routes to the lead.
3. **Text.** The image markup is stripped. When the remaining card fits Telegram's 1,024
   character caption limit, it rides on the first photo; otherwise the photos are sent
   first and the normal text (or rich parts) follows. If the stripped reply is empty
   (only images), the photo(s) are sent with no caption and no separate “finished”
   heading message.
4. **Failures.** A missing, oversized, non-image or out-of-root file is not fatal: its alt
   text (or filename) stays in the text as
   `🖼 proof.png — image not sent: file not found`. The turn still notifies. Sends use the
   normal outbox, so 429 and transient errors retry; a retry after the text failed does not
   upload the album again. There is no continue-session footer and reply routing is
   unchanged.

## Work view

`/status` and `/sessions` answer “what is in work?” rather than only the lead state:

1. **Lead header.** One line: status, title and id of the bound Telegram lead, or a note
   that no lead is bound.
2. **Crew.** `GET /api/crew/workers` and `GET /api/crew/tasks?status=running,queued` from
   Chamber Control: every worker with its status, current task, queued task titles and
   relative times. Idle workers show their last task; paused workers are marked.
3. **Busy / waiting sessions.** Other top-level OpenCode sessions in `busy` or `waiting`
   state, with pending-answer counts, project and relative update time. The lead is not
   repeated here. Idle sessions are not listed.
4. `/sessions` numbers the session list and shows up to three queued tasks per worker;
   `/status` is the compact version. `/sessions` still stores the shown ids for the
   session-deleted cleanup.

Chamber Control is optional. If it is missing, disabled or not answering, the commands
show `Crew unavailable — Chamber Control is not answering. Showing OpenChamber sessions
only.` and still list the busy/waiting sessions. The work view is user-initiated; it never
creates session-event cards, and event delivery remains lead-only. `/digest` stays
lead-scoped.

## Crew completion wakes

Crew workers report inside Crew, not to the user. When a Crew task finishes, Telegram Desk
wakes the **Telegram lead session** with one prompt so the lead can tell the user in its own
words what finished. It never sends a direct chat message itself, creates no session-event
card and never talks to the chat on a worker's behalf:

```
# Crew task completions
From: Telegram Desk, via Chamber Control. …
You are the user's lead. Tell the user in your own words what finished. …

1. Ship the STT card
id: ctask_8f3e…
Workers: Forge, Voice
Outcome: done · 12m
Review: accepted · accept · round 1
Summary: <≤500 characters>
```

A task that arrived through `--notify` without QA shows `Review: none (notify)` in place of
the review line, so the lead knows the result did not pass through the gate.

The prompt also tells the lead it may read `crew report <taskId>` for the full details and
include proof photos only when useful. Failed tasks are listed with `Outcome: failed` and
their error summary. One prompt covers the whole poll batch (up to 10 tasks); there is no
continue-session footer and reply routing is unchanged.

- **QA gate and notify opt-in.** The lead wake stays strict by default: a `done` task
  with `review.status === 'accepted'`, or a `failed` task with
  `review.status === 'escalated'`, is lead-facing. A `done` task with `task.notify === true`
  is the explicit exception: it wakes even when review is `disabled`, `skipped` or absent
  (for example `--no-review --notify`), but never when the review was `rejected`; a rejected
  task stays on the escalation path and only a `failed` escalation wakes as failed. A QA
  review task (`reviewOf`) is skipped, and a raw executor failure (`review.pending`), a
  legacy done task without review state and a skipped/disabled review without `notify` stay
  silent. The accepted prompt carries `Review: accepted` and `Workers` includes QA; a
  notify-only task carries `Review: none (notify)`; the escalated prompt carries
  `Review: escalated · reject` and the QA findings, so the lead can report the rejection
  without reading the QA task.

- **Polling.** Every 45 seconds the service asks Chamber Control for
  `/api/crew/tasks?status=done,failed&limit=100`. There is no CC feed, so this is a bounded
  poll, not a push. `TELEGRAM_DESK_CREW_NOTICE_INTERVAL_MS` overrides the interval (minimum
  5 seconds, for tests).
- **Delivery.** The prompt goes to `leadSessionId` through the same host `sessions.send`
  path a plain Telegram message uses. It does not use the outbox. If the send fails, the
  tasks are not marked and the next poll retries; the panel shows the error.
- **Watermark.** `state.json` stores `crewNotices.cursor` (newest `finishedAt` handled) and
  the notified task ids. The first successful poll seeds the cursor past every existing
  finished task, so installing this version does not replay the Crew history. Every later
  poll wakes the lead about tasks at or after the cursor that were not handled yet, which
  catches up a task finished between runs or while the service was restarting. A restart
  keeps the cursor, so the lead is not woken twice.
- **No lead.** Without a bound lead nothing is sent. The batch is consumed silently so
  binding a lead later does not replay old work; the full reports stay in Crew.
- **Toggle.** The panel's **Turn notifications** card has **Wake lead on Crew task
  completion** (on by default). Turning it off stops polling; turning it back on seeds again
  instead of replaying tasks that finished while it was off. The toggle is persisted in the
  extension state, not in an environment variable.
- **CC unavailable.** A stopped or unreachable Chamber Control is a silent retry: the poll
  records `crewNotices.lastError` for the panel and the bot keeps working. `/status` shows
  `Crew task wakes: on|off · toggle in the Telegram Desk panel.`

## Chamber Control menu

Install and approve the **Chamber Control** extension (the `chamber-control` service) if you
want the `/cc` menu. Telegram Desk does not modify it and does not require it: every other
command keeps working when it is absent.

Send `/cc` in an allowed chat. The bot sends **one** message and edits it for the whole
session; **Back**, **Refresh** and **Close** are on every section. `/cc` is user-initiated, so
it works for allowlisted or paired chats while a **Telegram lead** is set. Menu actions never
create session-event cards, and session-event delivery stays lead-only.

| Section | What it shows | Buttons wired to Chamber Control |
|---|---|---|
| **Now** | Open questions and permissions | Permission **Allow once** / **Deny** (`POST /api/inbox/:id/answer`), simple form option answers (`values`), page questions as a real text reply (`{text}`), **Snooze 15m** (`/api/inbox/:id/snooze`) |
| **Questions** | Pending questions from the lead, with a count and the source session | The existing item view: simple form options (`values`), page questions as a text reply (`{text}`), **Snooze 15m**; an empty state when nothing is pending |
| **Crew** | Workers, status, load and last report | **Open** opens the worker's chat at `<app>/?session=<id>` (`url` button) when the app address is known, with **Copy id** on the worker card for a phone or another machine; without an address the button is **Copy id** (`copy_text`). A deleted worker session gets no button. **Pause** / **Resume**, **Report**, **Remove** with confirmation (`DELETE /api/crew/workers/:id`). Remove is registry-only and never deletes a worker session; busy workers offer a second, explicit force-remove confirmation. |
| **Lead** | The selected lead's header-menu digest: title, Suggestions, New since your last message, Now (Needs you when present) | **Open lead** (`<app>/?session=<id>` or **Copy id**), **Refresh**, and **Use: …** to switch the selected lead (`GET/POST /api/lead`). Suggestions are read-only. |
| **Pulse** | Watchdog alerts | **Stop** with confirmation, **Retry**, **Send** (text prompt), **Snooze 15m**, **Resolve** (`/api/pulse/action`, `/resolve`, `/snooze`) |

The legacy **Queue**, **Ledger**, **Find**, **Away** and **Policy** screens and handlers remain
loadable for compatibility, but they are not linked from the main menu.

**Lead Desk.** The **Lead** section reads the digest from the installed Chamber Control service
(`GET /api/lead`), which in turn reads `metadata.openchamber.lead.digest` from OpenChamber's
local app API. The default is the user's **main lead** (the lead with a user work title), so the
main lead is what you see; the Telegram lead and every other lead with a digest are one **Use: …**
press away. The selection is shared with the Chamber Control page's **Lead** tab and is
persisted there. The digest is never generated by Telegram Desk. **Open lead** is a URL button
(`<app>/?session=<id>`) when the app origin is known, otherwise **Copy id**; suggestions are
read-only in this phase.

A worker's **Open** uses the app origin discovered for the CC client and appends
`/?session=<sessionId>`, which the OpenChamber web UI resolves to that chat. When the origin is
missing or not `http(s)`, or the worker session was deleted, no URL is rendered: the button
copies the session id instead, so a dead address is never offered. Like the question card's
**Open OpenChamber**, a loopback origin opens only on the machine running OpenChamber; from
another device use the **Copy id** button on the worker card.

Menu navigation and action buttons carry `td1:m:<opaque-ref>` (well under 64 bytes). The ref
maps in service state to the screen and, for an action, its parameter object. URL buttons carry
their link and copy buttons carry `copy_text`; neither needs a ref. Refs have a 30-minute
TTL. An action ref is marked `started` and flushed **before** the network call, then `done`;
a second press says “Already handled” and cannot fire the action again. Destructive actions
open a separate confirmation screen, and only its confirm button carries the action. Text
prompts are bound to the menu message and consumed by the next non-command reply.

**CC transport.** The primary path is OpenChamber's local app proxy:
`POST /api/guests/chamber-control/service/request` with
`{ method, path, query?, body? }`, where `body` is a JSON string. OpenChamber attaches the
target service's bearer itself, so the CC token is never needed, stored or logged by Telegram
Desk. The app origin is discovered from `TELEGRAM_DESK_APP_URL`, `OPENCHAMBER_APP_URL`,
`OPENCHAMBER_AGENT_TOOL_URL`, `OPENCHAMBER_APP_PORT`/`TELEGRAM_DESK_APP_PORT`, or
`desktopLocalPort` in `~/.config/openchamber/settings.json`, in that order. If the proxy route
is missing or refuses the local request, the client falls back to the runtime file the CC
service writes for its CLI (`guest-data/chamber-control/runtime.json`, or
`CHAMBER_CONTROL_DATA_DIR`); that token stays in memory, is sent only to `127.0.0.1`, and is
never logged or persisted. Requests time out after six seconds.

**Degradation.** The main menu reads `GET /status`; each section reads its own endpoint. If
Chamber Control is not installed, disabled, starting or an endpoint fails, the menu shows an
error card with **Retry**, **Back** and **Close**; the process never crashes. Actions that the
installed version does not expose are simply not rendered. A complex form with several
fields, free text, multiselect or `external` fields is shown read-only with its field list and
**Open OpenChamber** (a URL button when the app address is known, otherwise a short
instruction screen); the menu does not fabricate an answer. “Where to answer” is a local
`127.0.0.1` URL, so it opens only on the machine running OpenChamber.

## How a question is answered

A `question-asked` event carries a form. The bot stores the form, creates one opaque callback
ref per button and renders the card. Telegram limits `callback_data` to 64 bytes, so the
button does not carry the session and form IDs directly; the persisted ref table does.

- One choice field: pressing a button calls `sessions.answerForm` immediately.
- Several fields: choices are stored, text fields are answered by replying to the card, and
  a **Submit answer** button appears when every required visible field is answered.
- Conditional fields (`when`) are evaluated on every render; answers to hidden fields are
  dropped.
- A required `external` field cannot be answered from Telegram; the card says to use
  OpenChamber.
- `ask.kind: "page"` cannot be answered by a service at all. The bot sends a notice; reply
  to it to send text to the session, which closes the page in OpenChamber.
- **Dismiss** calls `answerForm(..., null, "Dismissed from Telegram.")`.

Answers are idempotent by Telegram callback id. A request that was already answered in
OpenChamber produces a 404 from the host; the card is edited to “already settled” and the
press does nothing else.

## Emoji reactions

`getUpdates` asks for `message_reaction` as well as `message` and `callback_query`. A
reaction update carries the chat, message id, user and the old/new reaction arrays; the
message text is not included, so the service resolves the target by
`chatId + messageId` in persisted state:

| Target | What a reaction can do |
|---|---|
| Permission card | 👍 ✅ ❤️ 👌 = `allow`, 👎 ❌ = `deny`; the card is edited like a button press |
| Form with one visible field | A boolean field, or a single-choice field with exactly two options whose labels clearly mean yes and no (`да/нет`, `yes/no`, `ок/отмена`, `разрешить/запретить`, `подтвердить/отклонить`); answered through the normal form path, including auto-submit |
| Menu, ordinary bot message, closed card, anything else | Nothing is answered; one compact prompt goes to the bound lead |

Only additions are news: a removed reaction, a repeated old/new pair, or the same
`chat + message + user + emoji` twice (kept in `state.reactions` for 7 days) is ignored.
Reactions are accepted only in the primary chat from a user in the effective allowlist;
bots and other chats are ignored. Unclear cases (three or more options, unknown labels,
a closed form or permission, a stale card from another session) are never guessed: they are
forwarded to the lead with the emoji and the card title, and the lead decides. Custom emoji
are forwarded as `[custom emoji]` and never answer automatically.

## Security

- The service binds to `127.0.0.1` only and requires
  `Authorization: Bearer $OPENCHAMBER_SERVICE_TOKEN` on every route, including `/health`.
- The bot token is never returned by `/status`, never stored in `state.json`, and is
  redacted from logs together with bearer values. Its storage is OpenChamber's:
  `guest-auth.json` in the OpenChamber config folder holds it in plain text (see above).
- `/media` and `/notify` also require a lead-only media token. It is the secret **Lead-only media token**
  integration setting when valid, otherwise `<service data dir>/media-token` generated with
  32 random bytes and mode 0600. A request without it gets `403`; the token is never in a
  `/media` body, a response or a log.
- **Residual risk:** that token is a shared secret, not caller identity. The guest proxy and
  the agent-tool endpoint do not give Telegram Desk a verifiable caller session, so a worker
  with shell access under the same OS user can read the setting or token file and send. The
  boundary is worker isolation/policy; keep it out of worker prompts and approval work on the
  lead. A fixed setting relocates the secret to `guest-auth.json` (also plain text), not a
  hard boundary. For a hard boundary, isolate workers at the OS/account level.
- Only allowlisted user or chat IDs are processed. Unknown non-`/start` commands are ignored.
- Pairing is private-chat only, one code at a time, 10-minute TTL, one use, and rate
  limited per chat.
- Text in ordinary messages is HTML-escaped, and Telegram parse errors fall back to plain
  text once. Rich messages carry the agent's Markdown to Telegram's rich-text parser; if
  Telegram refuses one, the same reply goes out as escaped HTML parts.
- Ordinary messages stay under Telegram's 4096-character limit; a reply that does not fit a
  rich message is split across parts. Option labels, resources and titles have their own
  caps.
- Callback queries are deduplicated, updates and event IDs are deduplicated, and terminal
  refs (permission answer, submit, dismiss) are single-use in practice because the
  underlying request closes. Reactions are deduplicated by chat, message, user and emoji;
  a reaction must come from the primary chat and an allowlisted user, and only the exact
  yes/no emoji on an open unambiguous card can answer.
- The CC menu uses opaque refs with a 30-minute TTL. Action refs are marked started before
  the CC request and finished after it, so a repeated press cannot fire a terminal action
  twice. Destructive actions are behind a confirmation screen.
- The CC token is not read on the app-proxy path. On the loopback fallback it is read from
  CC's `runtime.json` into memory, used as a bearer to `127.0.0.1`, and never written to
  state, messages or logs. CC response errors are redacted like other errors.

## Persistence and restarts

State is `OPENCHAMBER_SERVICE_DATA_DIR/state.json`, written atomically with mode 0600. It
contains the Telegram offset, message→session/form routes, opaque callback refs, open forms
and permissions, the paired IDs, notification preference, the Crew notice watermark
(`crewNotices.cursor` and notified task ids), the lead binding
(`leadSessionId`, title, `setAt`, and the pause left by a removed lead), menu refs and prompt
bindings, the reaction dedupe keys, recent event metadata and the outbox. It contains no
token and no full transcript. The lead-only media token is a separate `media-token` file
with mode 0600 in the same data folder.
Menu refs and prompts are pruned when their TTL ends; an old button then answers “expired”.

After a service or OpenChamber restart the offset resumes, existing buttons keep working,
and undelivered cards are retried from the outbox. Session events are delivered by
OpenChamber at most once with a 10-second timeout; the service acknowledges quickly and
sends from the persisted outbox. The state also holds answers typed into open forms and
rendered card text in the outbox (needed to deliver after a restart); remove the extension
to delete its data folder.

## Limitations

- **No “Always allow”.** That action is deliberately a click in the app.
- **Page questions cannot be answered from a service.** Use OpenChamber or reply to the
  notice to send text to the session.
- **Event content is at most once.** A turn that fails while the service is down is not
  replayed by OpenChamber. The outbox helps with outbound sends, not with host events.
- **OpenCode session list is optional.** It needs the separately approved `opencode` grant.
  Without it, `/status`, `/sessions` and the lead picker only know sessions observed in
  events since the service started.
- **The lead is one session, not one project.** A subagent session cannot be chosen. A
  deletion that happens while the service is down is detected on the next startup only when
  the OpenCode list is complete (non-empty and under its 100-session cap) and the host answers
  404. An archival is detected when OpenCode's `archived=true` session read still returns the
  record with `time.archived` or `archivedAt` (up to its 100-session page). If that read omits
  the record, a host-resolved archived lead stays bound until a person binds another lead or
  clears it.
- **`/new` needs OpenChamber 2.8 or newer** and a model selected for new sessions. It starts
  in the directory of the most recent top-level session; open a project or a session in
  OpenChamber first.
- **Prompt budget.** OpenChamber lets a service send at most 60 prompts an hour; `/new`,
  plain messages to the lead and replies share that budget and report the limit when it is
  reached.
- **One poller per bot.** Do not run two OpenChamber instances with the same bot token; a
  `getUpdates` conflict backs off but only one process can poll. Use a dedicated bot with
  no webhook set; a webhook makes `getUpdates` fail with a 409.
- **Group chats.** Allowing a group lets every member press its cards; the bot pairs only
  private chats. Prefer private chats for questions and permissions. Reactions are stricter
  than buttons: the reacting user must be in the allowlist as well as the primary chat.
- **Images only.** Photos and image documents are sent as real image attachments; other
  files and inline keyboards from the user are not forwarded. A non-image document is
  ignored. Emoji reactions are handled as described above; a reaction on an unknown message
  id is forwarded to the lead without guessing what it meant.
- **The CC menu depends on Chamber Control.** The installed service must expose the
  endpoints named above. Missing endpoints hide their buttons; they never crash the menu.
  Now, Questions, Crew and Pulse lists show the first few open items and point to Chamber
  Control for the rest (there are no list pagination endpoints). The ledger pages the newest
  100 events because CC has no cursor. Complex forms are read-only in Telegram; page
  questions answer through CC's real `{text}` path.
- **Crew Remove never deletes a session.** It is registry-only. A busy worker needs the
  explicit force-remove confirmation, which cancels its crew tasks but still keeps the
  OpenChamber session. The menu never creates, archives or deletes a session.
- **The app proxy is loopback and unauthenticated only when OpenChamber has no UI password.**
  With a UI password the proxy refuses anonymous local calls and the client falls back to
  CC's `runtime.json` loopback path. That fallback is local to the OpenChamber server.
- **Bot messages are English in v1.**
- **The integration “API token” field is unused** because the SDK does not expose the
  integration token to services. Use the secret **Bot token** setting.

## Development

```bash
npm install
npm run build     # rebuilds panel/main.js from panel/src/main.mjs
npm test          # node:test unit + smoke tests (357 tests)
npm run check     # manifest, packaged files, IIFE panel
```

The package ships built JavaScript. OpenChamber never compiles the extension. After editing
`panel/src/main.mjs`, run `npm run build` and reload the extension.

Layout:

```
package.json          manifest + scripts
icon.svg              rail icon
panel/index.html      panel markup
panel/style.css       theme-aware styles
panel/src/main.mjs    panel source (SDK host bridge)
panel/main.js         built classic IIFE
service/main.js       service entry
service/app.js        loopback HTTP server, poller, settings
service/lib/          Telegram, host, OpenCode, CC client, menu, store, forms, commands, outbox, media, media auth
scripts/send-mockup.mjs  lead helper for POST /media (reads the token file)
scripts/notify.mjs       lead typed started/result/question helper
tests/                unit and loopback smoke tests
docs/design.md        architecture, data model, security, Mermaid flows
docs/smoke-test.md    real-bot checklist
```

### Real Telegram smoke test

The unit smoke test uses a mocked Telegram and host. To check the real Bot API without
putting the token in chat:

```bash
# PowerShell
$env:TELEGRAM_BOT_TOKEN="<paste locally>"
$env:TELEGRAM_CHAT_ID="<your numeric chat id>"
npm run smoke:telegram
```

The script calls `getMe` and sends one test message. It never prints the token. For the full
UI path, follow `docs/smoke-test.md`.

## SDK notes

The extension uses `sessionEvents`, `sessionControl` (`answers: true`), and the `opencode`
service role. It does not patch OpenChamber or OpenCode. The important mismatch between the
brief and the SDK is documented in [`docs/design.md`](docs/design.md#1-what-the-sdk-actually-gives-us):
there is no session-list method on `sessionControl`, callback data is tiny, and integration
tokens are not readable by services.
