# Telegram Desk — design

Telegram Desk is an OpenChamber extension that carries questions, permission requests,
turn notices and the user's answers between Telegram and OpenCode sessions. Version 2.1
replaces the single "Telegram lead" with a project → session menu and removes Chamber
Control entirely.

## 1. SDK contracts used

| Contract | What it gives | Where used |
|---|---|---|
| `contributes.sessionEvents` | `question-asked`, `permission-asked`, `turn-finished`, `turn-failed`, `turn-started`, `session-created`, `session-archived`, `session-deleted`; `content: true` adds transcript fields | Cards, notices, deletion/archival cleanup |
| `contributes.sessionControl` | `sessions.start`, `sessions.send`, `stop`, `status`, `lastReply`, `retry`, `answerForm`, `answerPermission` | Commands, menu and callbacks |
| `contributes.sessionControl.answers` | Answering forms and permissions with the user's authority | Button callbacks |
| `service.provides: ["opencode"]` | `GET /api/session`, `/api/session/active`, `/api/session/:id`, `/api/session/:id/message`, `GET /api/project` | Project/session menu, status, turn-origin filter |
| `sessions.start` | Creates a session with `prompt`, optional `projectId`/`directory`/`title`; returns `{ sessionId, directory }` | Menu "New session" and `/new` |
| `service.keepRunning: true` | Starts the service with OpenChamber and restarts it if it dies | Long polling |
| `integration.settings` with `secret: true` | Bot token, read by the service through `readSettings()` | Telegram client |
| `host.serviceRequest` (host proxy `POST /api/guests/:id/service/request`) | The panel reaches the extension's own loopback service; the host adds the service bearer | Panel polling and actions. Chamber Control is never called. |

`callback_data` is still limited to 64 bytes. A button carries a 10-character random ref;
the screen and parameters live in `store.state.menuRefs`.

## 2. Architecture

```
Telegram users
     │  long poll + sendMessage
     ▼
Telegram Bot API  ◄──────────────┐
                                 │ HTTPS
┌────────────────────────────────┴─────────────────────────────┐
│ OpenChamber host (web / desktop / server)                    │
│                                                              │
│  panel iframe ──serviceRequest──► loopback proxy ──┐          │
│         ▲                                         │          │
│         │ host events                             ▼          │
│  ┌──────┴───────────────────────────────────────────────┐    │
│  │ Telegram Desk service (Node, 127.0.0.1)              │    │
│  │  HTTP: /health /status /sessions /pair /test         │    │
│  │        /voice-status /voice-config /notify-mode      │    │
│  │        /allowlist/remove /session-events            │    │
│  │  poller ── outbox ── command router ── menu engine    │    │
│  │  session-event gate ── workspace (projects/sessions) │    │
│  │  state.json in OPENCHAMBER_SERVICE_DATA_DIR          │    │
│  └──────┬───────────────────────────────┬───────────────┘    │
│         │ host callback /service/call   │ OpenCode reads       │
│         ▼                               ▼                     │
│  sessions.send/start/answer…       /api/session, /api/project │
└──────────────────────────────────────────────────────────────┘
```

The panel never sees the bot token. It calls the service through the host's
`serviceRequest` proxy; the service returns only status metadata. The proxy body is a JSON
string.

## 3. Data model

`OPENCHAMBER_SERVICE_DATA_DIR/state.json` is written atomically (temp + rename, mode 0600).

```jsonc
{
  "version": 1,
  "offset": 123456,
  "pairedIds": [123456789],
  "primaryChatId": 123456789,
  "selection": {
    "sessionId": "ses_…",
    "title": "…",
    "projectId": "prj_…",
    "projectName": "…",
    "directory": "/repo",
    "chatId": 123456789,     // the chat that made the choice
    "setAt": 0
  },
  "lastProject": { "id": "prj_…", "name": "…", "directory": "/repo", "at": 0 },
  "messages": { "chatId:messageId": { "sessionId": "ses_…", "kind": "form", "formKey": "…" } },
  "refs": { "ab12cd34ef": { "kind": "question", "sessionId": "ses_…", "formId": "frm_…", "fieldKey": "…", "value": "…" } },
  "forms": { "ses_…:frm_…": { "answers": {}, "chatId": 0, "messageId": 0, "closed": false } },
  "permissions": { "ab12cd34ef": { "sessionId": "ses_…", "requestId": "perm_…", "closed": false } },
  "menuRefs": { "ab12cd34ef": { "kind": "menu", "chatId": 0, "messageId": 0, "screen": {}, "action": null, "status": "pending", "expiresAt": 0 } },
  "menuPrompts": { "chatId:messageId": { "name": "session.create", "params": {}, "back": {}, "expiresAt": 0 } },
  "sessionRegistry": { "ses_…": { "title": "…", "parentId": null, "projectId": "prj_…", "directory": "/repo", "status": "idle" } },
  "watchedSessions": { "ses_…": 0 },
  "preferences": { "notifyMode": null },
  "outbox": [ { "id": "…", "chatId": 0, "text": "…", "sessionId": "ses_…", "photos": [], "keyboard": [] } ],
  "recentEvents": [ { "id": "…", "type": "turn-finished", "sessionId": "ses_…", "delivery": "sent" } ],
  "stats": { "events": 0, "sent": 0, "answers": 0, "errors": 0, "ignored": 0 }
}
```

A 1.18 state file with `leadSessionId`/`leadSessionTitle`/`leadSetAt` is migrated on load:
that session becomes the initial `selection`. `leadPaused` is ignored. The old fields are not
written back.

Lifecycle and pruning:

- `messages` and refs are kept for 14 days; open forms and permissions for 7 days, closed
  forms for 1 day.
- `processedCallbacks` (3 days), `seenEvents` (7 days), `seenUpdates` (1 day) are bounded.
- `menuRefs` and `menuPrompts` expire after 30 minutes and are capped at 600 and 100
  entries.
- The outbox is capped at 100 items; old items are dropped with a recorded failure.
- `session-deleted` removes the session from the registry and watch table and drops its
  queued outbox items. Open forms and permissions close with a note, while refs and message
  routes stay, so an old reply still resolves and the host answers “Session not found”.

## 4. Flows

### 4.1 Project and session menu

```
/menu
  │
  ▼
workspace.listProjects() ── GET /api/project ──► project list (paginated)
  │
  ├─ project ── workspace.listSessions({project}) ── menu with sessions
  │     ├─ session ── store.setSelection + enforceSelection(closeCards)
  │     └─ New session ── prompt screen
  │            └─ next reply ── host.sessions.start({prompt, projectId, directory, title})
  │                   └─ store.setSelection + enforceSelection + confirmation
  └─ Clear selection ── store.clearSelection + enforceSelection
```

Projects come from OpenCode's registered projects. If a host does not expose
`GET /api/project` (or returns none), `workspace.js` derives projects from the distinct
session directories, so a project with sessions is always visible. Sessions are filtered by
`projectId` first and then by directory containment (worktrees included). Only top-level,
non-archived sessions are listed.

The menu edits one message. Navigation refs are stored with an absolute expiry; a crashed or
retried press cannot run an action twice because the ref is marked `started` before the host
call.

### 4.2 Selection gate

Every session event is checked before any handler:

```
event.session.id === selection.sessionId ?
  yes → normal handlers (question, permission, turn, delete/archive)
  no  → record ignored, bump stats.ignored, return
       (session-deleted still cleans the registry/outbox/cards)
```

With no selection, every session event is ignored. The selected session's turn notices
bypass the per-session and global cooldowns; outbox pacing and Telegram 429 handling still
apply. Questions, permissions, forms and outbox cards are created only for the selected
session.

`enforceSelection({ closeCards })` is called on startup and after every selection change:
queued cards for other sessions are dropped and their open cards close with
“This session is not the current Telegram selection.”

### 4.3 Question

```mermaid
sequenceDiagram
  participant OC as OpenCode session
  participant H as OpenChamber host
  participant S as Telegram Desk service
  participant T as Telegram
  participant U as User

  OC->>H: agent asks a form
  H->>S: POST /session-events question-asked (content)
  S->>S: selection gate + persist form, refs, outbox item
  S-->>H: 200 {ok:true}
  S->>T: sendMessage (escaped HTML + inline keyboard)
  T-->>S: message_id
  S->>S: map chat:message -> session/form
  T->>S: callback_query q:ref
  S->>S: allowlist + idempotency + selection gate + ref lookup
  S->>T: answerCallbackQuery
  alt single choice / complete form
    S->>H: sessions.answerForm(sessionId, formId, values)
    H->>OC: form answer, turn continues
    S->>T: editMessageText "Answered"
  else more fields
    S->>T: editMessageText updated card
  end
```

### 4.4 Permission

```mermaid
sequenceDiagram
  participant H as OpenChamber host
  participant S as Telegram Desk
  participant T as Telegram
  participant U as User

  H->>S: permission-asked (requestId, action, resources)
  S->>T: Allow / Deny card
  U->>T: presses Allow
  T->>S: callback_query p:ref:a
  S->>H: sessions.answerPermission(sessionId, requestId, {decision:"allow"})
  S->>T: edit card "Allowed once"
```

### 4.5 Reply routing

A reply to a bot message uses `messages[chatId:messageId]`:

- an open form field → `answerWithText`, edit the card;
- otherwise → `sessions.send(route.sessionId, quote + text)`;
- no route → the `/menu` hint.

A reply is not redirected to the current selection; it belongs to the message's session.
This keeps old cards and confirmations usable after a selection change. A callback from a
card whose session is no longer selected is closed as stale and never reaches the host.

### 4.6 New session

```
New session → prompt screen (chat:message in menuPrompts)
  → user replies with text
  → host.sessions.start({
       prompt: text,
       projectId: project.id (unless synthetic "dir:"),
       directory: project.directory,
       title: first 80 chars
     })
  → store.touchSession + watchSession + setSelection
  → enforceSelection({ closeCards: true })
  → edit the menu message to the project screen with a confirmation
```

`/new <task>` uses the selected session's project, or `lastProject` if nothing is selected.

### 4.7 Turn notices and the noise filter

`turn-finished`/`turn-failed` first close open cards for the session (a question blocks the
turn), then:

1. the selection gate;
2. `off` mode and subagent suppression;
3. read the newest OpenCode messages and classify the turn origin: a real user message is
   forwarded, `# Crew chat …`, `promptedBy`, scheduled and synthetic turns are suppressed;
4. `NO REPLY` and empty replies are suppressed;
5. the reply formatter builds one rich message or parts; explicit image embeds are extracted
   and sent as a photo album, with the caption when it fits;
6. the outbox delivers with pacing and 429 backoff.

### 4.8 Deletion and archival

`session-deleted` for the selected session: drop its outbox, close its cards, clear the
selection, enqueue a “Selected session removed — use /menu” notice to the chat that chose
it. `session-archived` does the same for the selected session. For any other session,
`session-deleted` still clears the registry/watch entries and closes its cards without
touching the selection. No automatic selection follows a removal.

### 4.9 Voice

```
message.voice ── getFile ── download OGG/Opus (20 MB, memory only)
        │
        ▼
ffmpeg pipe:0 ── PCM16 mono 16 kHz
        │
        ├─ sidecar URL set ── status + WS at the sidecar (GigaAM v3)
        │        │              saved setting, else VOICE_STT_URL
        │        └─ sidecar down / no model ── fall back to OpenChamber
        │
        └─ OpenChamber ── GET /api/config/settings (sttLocalModel)
                  │        └─ status + WS with localModel=<selected>
                  ▼
final transcript ── selection gate ── sessions.send ── ack with a short preview
```

No audio is written to disk. A missing model still downloading, a missing ffmpeg, silence
and timeouts are normal replies. The selected model in **Settings → Voice** is passed to
both the status call and the WebSocket. The sidecar URL order is `setting → VOICE_STT_URL →
default`; the default is probed but not used as a target unless saved.

### 4.10 Photos

```
message.photo / image document
        │  largest photo or image/* document
        ▼
getFile ── download (10 MB photo / 20 MB document)
        │
        ▼
<data dir>/media/<uuid>.<ext>  (0600, pruned after 1 hour)
        │  file: URL (fallback: data: URL on 400/422)
        ▼
POST /api/session/<selectedId>/prompt?directory=<dir>
     files: [{ uri, name }], text: caption or default
        │
        ▼
ack: Photo/Image sent to <title>
```

Outgoing reply embeds are scanned from the final reply only (`![alt](path)`,
`<img src>`). Local paths are limited to the temp opencode folder, `Documents` or the
session directory; JPEG/PNG by magic bytes, 10 MB each. A refused embed stays as one short
line and never fails the turn.

### 4.11 openui-lang screenshots

The Telegram client wrapper (`createOpenUiTelegram`) is the single outbound point. Text,
parts, captions and rich markdown with an `openui-lang` fence are passed to the renderer,
screenshotted through the system Chrome/Edge over CDP and sent as a photo; the program text
is never delivered. The cache lives in `<data dir>/openui-cache`. A missing browser, CDP
error or timeout drops that image and keeps the clean text.

### 4.12 Panel

The panel shows connection, pairing, the **read-only** current session (from `/status`),
notification mode, voice notes and recent events. It cannot change the selection; `/menu`
in Telegram is the only selector. Diagnostics and voice settings sit in collapsed details,
and the pairing action is the primary button until a code exists or a chat is paired. A chat
can be removed only after a confirmation dialog; chats from the settings allowlist are
managed in settings. **Use the integration setting** clears the panel's notification
override. `GET /status` exposes `selection`, `pending`, `events`, `preferences` and service
facts, never the bot token.

## 5. Security

- **Loopback only.** `server.listen(port, '127.0.0.1')`.
- **Bearer everywhere.** Every route compares `Authorization: Bearer
  <OPENCHAMBER_SERVICE_TOKEN>` in constant time.
- **Allowlist.** Messages and callbacks require `from.id` or `chat.id` in the effective
  allowlist. Menu prompt replies re-check the allowlist at reply time. Reactions require the
  active chat and an allowlisted human user.
- **Pairing.** 8-character codes, 10-minute TTL, one use, private chats only, limited
  attempts per chat. A new pairing sets the primary chat if none exists.
- **Token isolation.** The bot token lives only in the secret integration setting and
  service memory; it is never written to state, returned by `/status`, logged or accepted
  by a route. The logger redacts token and `Bearer` patterns.
- **No media token.** `/media`, `/notify`, the `media-token` setting, `media-auth`,
  `media-out` and `typed-notify` are removed. Photos from the user use the app prompt API;
  images in a session reply use the outbox.

## 6. Failure handling

- A host timeout on `/status` keeps the last good snapshot in the panel and marks the header
  as reconnecting; the 5-second poll retries. After three failures the panel shows a
  reconnect card with a manual Retry; with no snapshot, the operational cards stay hidden
  and the facts show `—`.
- Session events are answered immediately; a failed outbox item is retried with pacing and
  Telegram `retry_after`.
- A failed `sessions.start` in the menu re-shows the prompt with a readable reason
  (`NO_DIRECTORY`, `NO_MODEL`, `NOT_GRANTED`, `TOO_MANY_PROMPTS`, host failure).
- A session removed while the service was down has no event to replay. The selection stays
  until a live event for it or the user clears it; the project screen simply stops listing
  the missing session. This avoids clearing a live selection during a transient
  OpenChamber outage.
- The service never crashes on a malformed update, callback, menu ref or event.
