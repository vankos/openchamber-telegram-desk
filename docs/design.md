# Telegram Desk — design

Telegram Desk is an OpenChamber extension that carries the two things a chat UI cannot
carry to a phone: the agent's **questions and permission requests**, and the user's
**answers**. It also exposes a small command surface for operating sessions away from the
desk.

This document records the SDK facts the design relies on, the architecture, the data
model, and the security rules. It is intentionally shorter than the implementation.

## 1. What the SDK actually gives us

The extension is a normal guest package (`apiVersion: 1`) with a host service. Nothing
here patches OpenChamber or OpenCode.

### Available and used

| Contract | What it gives | Where used |
|---|---|---|
| `contributes.sessionEvents` | `question-asked`, `permission-asked`, `turn-finished`, `turn-failed`, `turn-started`, `session-created`, `session-archived`, `session-deleted`; `content: true` adds the transcript fields | Every card and notification; lead removal and deletion cleanup |
| `question-asked` content | `ask.kind` (`form` or `page`), form `id`, `title`, `fields[]` with `key/type/title/description/required/options/custom/when` | Form cards and answers |
| `permission-asked` content | `action`, `resources[]`, `message` | Allow/Deny cards |
| `turn-finished` / `turn-failed` content | `sessionTitle`, `reply` (64k cap), `replyTruncated`, or `error { type, message }` | Full turn notices (rich message or parts), error cards |
| `contributes.sessionControl` | `sessions.start`, `sessions.send`, `stop`, `status`, `lastReply`, `retry`, `answerForm`, `answerPermission` | Commands and callbacks |
| `contributes.sessionControl.answers` | `answerForm` / `answerPermission` with the user's authority | Button callbacks |
| `contributes.service.provides: ["opencode"]` | Loopback `/api/session` (and other listed reads) with the service bearer | `/status`, `/sessions`, `/digest` |
| `sessions.start` | Creates a session with `prompt`, optional `directory`/`projectId`/`title`/`model`/`agent`; returns `{ sessionId, directory }`; the session is marked `startedByExtension` | `/new` |
| `service.keepRunning: true` | Service starts with OpenChamber and is restarted when it dies | Telegram long polling |
| `POST /api/guests/:id/service/request` | OpenChamber's local guest-service proxy. A host service may call another approved guest's loopback service with `{ method, path, query?, body? }`; the host adds the target bearer. `body` is a JSON string. | `/cc` menu: Chamber Control reads and actions; the lead's `/media` mockup images |
| `integration.settings` with `secret: true` | Values stored by OpenChamber and readable only by the service via `readSettings()` | Bot token, optional lead-only media token, allowlist, notification default |

### Available but not usable, or deliberately unused

| Gap | Consequence |
|---|---|
| No `listSessions` in `sessionControl` | The service uses the separately approved `opencode` role. If that grant is missing, it falls back to sessions observed in events. |
| A service gets no context directory for `sessions.start` | `session.create` validates the directory, so `/new` passes the directory of the most recent top-level session; without one it asks to open a project first. |
| `callback_data` is limited to **64 bytes** | The callback carries a short random ref; the ref maps to `sessionId`, `formId`, `requestId`, and option value in persisted state. Embedding full IDs is impossible. |
| `question-asked` with `ask.kind: "page"` cannot be answered by a service | The bot sends a notice; a reply to that notice goes through `sessions.send`, which closes the page and delivers the text. |
| No "Always allow" | Permission cards offer **Allow once** / **Deny** only. "Always allow" remains a click in OpenChamber. |
| Integration auth token is not exposed to services | The bot token is a `secret` integration *setting*. The manifest still requires an auth kind, so the integration card shows a vestigial API-token field; see README for the exact setup. |
| Session events are delivered **at most once**, with a 10 s timeout | The service persists an outbox and answers the event endpoint immediately; a lost event is not replayed by the host. The outbox survives service restarts. |
| No arbitrary inbound network routes | The service is only reachable on its host-minted loopback port. Telegram is reached by outbound long polling. |
| No SDK helper for cross-guest service calls | `/cc` calls the app API route directly. The app origin is not injected: it is discovered from an explicit URL env, then `desktopLocalPort` in the desktop settings file. The app proxy rejects anonymous calls when a UI password is set; the client then falls back to CC's own `runtime.json` loopback listener. |
| Chamber Control has no single-item GET, no list pagination, and no worker-session deletion route | The menu caches the list response for the detail view, paginates the ledger locally, and labels Remove as registry-only. Complex forms stay read-only in Telegram. |
| VS Code / mobile clients | VS Code does not load extensions. Mobile clients see an already-running server service but never spawn one. |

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
│  │  HTTP: /health /status /sessions /lead /pair /test   │    │
│  │        /media (lead mockup images) /notify (typed)   │    │
│  │  /session-events                                     │    │
│  │  poller ── outbox ── command router ── form engine   │    │
│  │  menu engine ── CC client ────────────────────────┐  │    │
│  │  state.json in OPENCHAMBER_SERVICE_DATA_DIR       │  │    │
│  └──────┬───────────────────────────────┬────────────┼──┘    │
│         │ host callback /service/call   │ OpenCode   │       │
│         ▼                               ▼            ▼       │
│  sessions.send/stop/status/...     /api/session   app proxy  │
│                                                   │          │
│                                       ┌───────────┴──────┐   │
│                                       │ Chamber Control  │   │
│                                       │ service (guest)  │   │
│                                       └──────────────────┘   │
└──────────────────────────────────────────────────────────────┘
```

The panel never sees the bot token. It calls the service through the host's
`serviceRequest` proxy; the service returns only status metadata. The proxy body is a JSON
string: an object body is refused before the service sees it and surfaces as a host timeout in
the panel.

The lead session picker loads `GET /sessions` from the service, not the host's workspace list.
A failed or timed-out list stays local: the previous sessions and the active lead remain, the
active lead stays selected until the user picks another row, and the card offers **Retry
sessions**. A transient `HOST_TIMEOUT` / `HOST_UNAVAILABLE` on `/status` keeps the last good
snapshot instead of replacing the panel with a red timeout banner; the 3-second poll retries.
The 30-second session poll and the visibility-change reload recover the picker.

## 3. Data model

`OPENCHAMBER_SERVICE_DATA_DIR/state.json` is written atomically (temp file + rename, mode
0600). It contains no bot token and no full transcripts. The generated lead-only media token
is a separate `media-token` file, mode 0600, in the same folder; a fixed token lives in the
secret integration setting instead.

```jsonc
{
  "version": 1,
  "offset": 123456,                 // Telegram getUpdates offset
  "pairedIds": [123456789],         // IDs learned through the pairing code
  "primaryChatId": 123456789,       // where event cards are sent
  "leadSessionId": "ses_…",         // the only session allowed to reach Telegram; null = mode-wide
  "leadSessionTitle": "…",          // title at bind time / last event
  "leadSetAt": 0,                   // when the panel bound it
  "leadPaused": false,              // true after the lead was deleted or archived; clears on bind
  "pairCode": { "code": "ABCD2345", "createdAt": 0, "expiresAt": 0 },
  "pairAttempts": { "chatId": [0] },
  "messages": {                     // bot message -> session routing
    "chatId:messageId": { "sessionId": "ses_…", "sessionTitle": "…", "kind": "form", "at": 0 }
  },
  "refs": {                         // opaque callback refs
    "ab12cd34ef": {
      "kind": "question", "sessionId": "ses_…", "formId": "frm_…",
      "fieldKey": "choice", "value": "yes", "label": "Yes", "at": 0
    }
  },
  "forms": {
    "ses_…:frm_…": {
      "sessionId": "ses_…", "formId": "frm_…", "title": "…",
      "fields": [ /* sanitized GuestFormField[] */ ],
      "answers": { "choice": "yes" },
      "chatId": 0, "messageId": 0, "closed": false, "updatedAt": 0
    }
  },
  "permissions": {
    "ab12cd34ef": { "sessionId": "ses_…", "requestId": "perm_…", "chatId": 0, "messageId": 0, "closed": false }
  },
  "processedCallbacks": { "callbackQueryId": { "at": 0, "outcome": "answered" } },
  "seenEvents": { "evt_…": 0 },
  "seenUpdates": { "123456": 0 },
  "reactions": {                     // chatId:messageId:userId:emoji -> at; pruned after 7 days
    "0:0:0:👍": 0
  },
  "sessionRegistry": {
    "ses_…": { "title": "…", "parentId": null, "directory": "/repo", "status": "busy", "updatedAt": 0 }
  },
  "watchedSessions": { "ses_…": 0 },
  "lastSessionLists": { "chatId": ["ses_…", null] }, // /sessions indexes; null keeps a deleted slot
  "menuRefs": {                      // /cc buttons; screen + action live here, not in callback_data
    "ab12cd34ef": {
      "kind": "menu", "chatId": 0, "messageId": 0, "label": "queue",
      "screen": { "name": "queue" },
      "action": null, "status": "pending", "expiresAt": 0, "at": 0
    }
  },
  "menuPrompts": {                   // next reply to a menu message, keyed chatId:messageId
    "chatId:messageId": { "name": "find.search", "params": {}, "back": { "name": "find" }, "expiresAt": 0 }
  },
  "preferences": { "notifyMode": null },
  "outbox": [
    { "id": "…", "eventId": "evt_…", "chatId": 0, "text": "…", "keyboard": [], "sessionId": "ses_…", "attempts": 0, "nextAt": 0 }
  ],
  "recentEvents": [ { "id": "…", "type": "turn-finished", "sessionId": "ses_…", "at": 0, "delivery": "sent" } ],
  "stats": { "events": 0, "sent": 0, "answers": 0, "errors": 0, "ignored": 0 }
}
```

### Why an opaque ref table

Telegram rejects `callback_data` over 64 bytes. A real session id plus form id already
exceeds that. Each button therefore gets a 10-character random ref. The ref table is the
authority: a press is accepted only if the ref exists, belongs to an allowed chat, and
the underlying request is still open. Refs are removed with their form/permission.

### Lifecycle and pruning

- `messages` and refs are kept for 14 days; open forms and permissions for 7 days, closed
  forms for 1 day.
- `processedCallbacks` (3 days), `seenEvents` (7 days), `seenUpdates` (1 day) are bounded.
- `menuRefs` and `menuPrompts` expire after 30 minutes and are capped at 600 and 100
  entries. A menu action ref is marked `started` before its network call, then `done`; a
  later press is acknowledged as already handled and never repeats the action.
- `recentEvents` keeps the last 40 metadata records for the panel and `/digest`.
- `outbox` is capped at 100 items; old items are dropped with a recorded failure.
- `session-deleted` removes the session from `sessionRegistry` and `watchedSessions` and
  drops its queued outbox items, so `/sessions` stops listing it at once. This cleanup runs
  for every deleted session, including non-lead sessions while a lead is bound and any
  deletion while the binding is paused. Open forms and
  permissions for that session are closed with a note, but their state, refs and message
  routes stay: an old button press is a stale no-op, and an old reply still resolves to
  that session (the host answers “Session not found”) instead of being sent elsewhere.
  The `/sessions` list index keeps its positions with a `null` hole when a session
  disappears, so a stale index never shifts onto a different session.
- A `session-archived` for the lead is handled like a deletion for delivery purposes: the
  registry/watch entry and queued cards are dropped, its open cards close with an archived
  note, the binding is cleared with `leadPaused: true`, and the primary chat is asked to
  choose a new lead. A `session-deleted` for the lead does the same after the normal
  cleanup. Neither event ever selects another session automatically.
- A deletion or archival while the service was down has no event to replay. After loading
  state the service probes the persisted lead once. A positive archived record from OpenCode's
  `archived=true` session read (`time.archived` or `archivedAt`) is treated like an archival:
  the binding is cleared with `leadPaused: true` and the primary chat gets an archived-while-
  offline notice, even if `sessions.status` still resolves the session. If the archived record
  is absent or unreadable, archive state stays unknown and that absence alone never clears the
  lead. The binding also stays when the active list contains it or `sessions.status` resolves.
  A deletion needs a complete, non-empty active list (under its 100-session cap) without the
  lead plus a host 404; empty, capped or failed lists and an unavailable OpenCode or host keep
  the binding. A panel bind or a live deletion/archive event that lands during the probe wins.
  A cleared binding stays paused across restarts, so the notice is sent once.

## 4. Flows

### 4.0 Lead gating

```
POST /lead {sessionId} ──► validate (OpenCode list, then host sessions.status)
                              │
                              ▼
                   state.leadSessionId + title + setAt
                   close other sessions' open cards
                   drop queued outbox items for other sessions
```

On startup, once state is loaded and the host/OpenCode clients exist:

```
state.leadSessionId ──► probe (raw archive record + active list + host status)
        │                         │                              │                    │
        │ present                 │ archived record              │ missing            │ unknown
        │ (list or host)          │                              │ (list + host 404)  │
        ▼                         ▼                              ▼                    ▼
   keep binding        clear + leadPaused:true         clear + leadPaused:true   keep binding
                       + archived/offline notice       + deleted/offline notice
```

`findArchivedSession` asks `/api/session?archived=true&limit=100` and returns the exact id
only when its record is archived; a missing record never clears anything. The public
`listSessions` still hides archived sessions and keeps its cap.
The probe captures the id and `setAt`; before clearing it re-checks both, so a panel bind,
clear or live `session-deleted`/`session-archived` that lands while the probe is in flight is
not clobbered. `unknown` includes an unavailable OpenCode or host, a failed request, an empty
list, a list at its cap, and a raw archive read that cannot confirm the id. The probe runs
once per startup, so a transient outage cannot clear the binding later and a paused state
sends no second notice on the next restart.

Every session event is checked before any handler runs:

- no lead, not paused → today's all/active/off policy;
- lead set and event.session.id === lead → normal handling;
- lead set and another session → record the event as `ignored`, increment
  `stats.ignored`, return; no registry, form, permission, ref or outbox entry. The one
  exception is `session-deleted`: its registry/watch/outbox/card cleanup always runs, while
  delivery stays ignored and the lead binding is untouched;
- no lead and `leadPaused` → every session event is ignored until a new lead is bound;
  `session-deleted` still runs its cleanup.

A question blocks the turn, so any `turn-started`, `turn-finished` or `turn-failed` for the
lead closes its open forms and permissions with
`Question answered or closed in OpenChamber.` before notification policy can suppress the
event; queued form cards are removed and the Telegram message is edited to the dismissed
state. On startup, the service asks `sessions.status` once per session that still has an open
card: `waiting` keeps the cards, `idle`/`busy` closes them, and a host error keeps them. This
is the only answer signal available because OpenChamber does not emit `question-resolved`.

The callback flow uses the same rule: a callback ref whose `sessionId` is not the lead is
closed as stale and acknowledged without calling the host. A reply to any bot
message is sent to the lead with its quoted context, except a reply to another session's
question card, which is closed as stale. `/status` and `/sessions` are command-only work
views (lead header, Crew work and other busy/waiting sessions); `/digest` uses the lead, and
`/new` is refused with the lead title and a plain-message hint.

### 4.1 Question

```mermaid
sequenceDiagram
  participant OC as OpenCode session
  participant H as OpenChamber host
  participant S as Telegram Desk service
  participant T as Telegram
  participant U as User

  OC->>H: agent asks a form
  H->>S: POST /session-events question-asked (content)
  S->>S: persist form, refs, outbox item
  S-->>H: 200 {ok:true}
  S->>T: sendMessage (escaped HTML + inline keyboard)
  T-->>S: message_id
  S->>S: map chat:message -> session/form
  T->>S: callback_query q:ref
  S->>S: allowlist + idempotency + ref lookup
  S->>T: answerCallbackQuery
  alt single choice / complete form
    S->>H: sessions.answerForm(sessionId, formId, values)
    H->>OC: form answer, turn continues
    S->>T: editMessageText "Answered"
  else more fields
    S->>T: editMessageText updated card
  end
```

### 4.2 Permission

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

### 4.3 Reply routing

```mermaid
sequenceDiagram
  participant U as User
  participant T as Telegram
  participant S as Telegram Desk
  participant H as OpenChamber

  T->>S: message with reply_to_message
  S->>S: read text/caption/from + look up chat:messageId
  alt target is an open form waiting for text
    S->>S: validate and store field value (no quote prefix)
    S->>T: edit card (submit when complete)
  else target maps to a session
    S->>S: prefix quote or message id
    S->>H: sessions.send(sessionId, "↪ В ответ на: …" + text)
    S->>T: "Sent to …"
  else no mapping
    S->>T: short help
  end
```

A reply to a normal bot message carries the target's `text`, or `caption` for a media
message, as one line capped at 200 characters:
`↪ В ответ на: <quoted>\n\n<reply text>`. A photo, album or other target with no text
falls back to `↪ В ответ на сообщение #<message_id>`. The quote is added only when the
text is forwarded to a session/lead; an answer to an open form, permission card or menu
prompt keeps its existing raw-text path and is never duplicated.

### 4.4 Restart

```mermaid
sequenceDiagram
  participant Host as OpenChamber
  participant S as Service
  participant T as Telegram

  Host->>S: spawn + env (port, token, data dir)
  S->>S: load state.json (offset, mappings, outbox)
  S->>Host: GET /health
  Host->>S: poll
  S->>T: getUpdates(offset)
  S->>S: drain persisted outbox
```

Offset and mappings survive. Long polling resumes where it stopped. The outbox replays
undelivered cards. There is a small at-most-once window if the process dies after Telegram
accepted a send but before the outbox item was removed; the message may repeat.

### 4.5 Chamber Control menu

```
/cc in an allowlisted chat
        │
        ▼
menu engine ── GET /status through the app proxy (or CC loopback) ──► one message
        │
        ├─ nav button: ref -> stored screen -> edit the same message
        ├─ action button: ref -> mark started -> CC request -> mark done -> edit
        ├─ url button: discovered app origin + /?session=<id> (Crew Open)
        ├─ copy button: copy_text carries the session id when no app URL is known
        ├─ destructive: ref -> confirm screen -> only the confirm ref carries the action
        ├─ text button: ref -> prompt screen -> bind chat:message -> next reply consumed
        └─ any failure: error card (Retry / Back / Close), no process crash
```

The main menu is **Now · Questions · Crew · Pulse · Lead**; `/questions` opens the
Questions screen directly. The legacy **Queue**, **Ledger**, **Find**, **Away** and
**Policy** screens and handlers remain loadable for compatibility, but they are not linked
from the main menu.

The menu is user-initiated and therefore runs before the lead gate; it never creates a
session event card and never changes `leadSessionId`. Menu callbacks carry only
`td1:m:<ref>`; the screen, action parameters and absolute expiry live in `menuRefs`. The
CC client discovers the app origin (`TELEGRAM_DESK_APP_URL`, `OPENCHAMBER_APP_URL`,
`OPENCHAMBER_AGENT_TOOL_URL`, an app port override, or `desktopLocalPort` in
`~/.config/openchamber/settings.json`). It posts to
`/api/guests/chamber-control/service/request`; if that route is missing it reads CC's
`runtime.json` and calls `127.0.0.1:<port>` with its bearer. The token is never stored or
logged. Requests use a 6-second `AbortController` timeout.

### 4.6 Voice notes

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
final transcript ── lead gate ── sessions.send ── ack with a short preview
```

The sidecar URL resolves in order: the setting saved from the panel (extension state), then
`VOICE_STT_URL`, then the default `http://127.0.0.1:8077` (probed but not used as a target
unless saved). A saved or cleared URL applies to the next request without an app restart.
The service checks the dictation status before fetching the file. Without a sidecar, it
reads `sttLocalModel` from `/api/config/settings` and passes it as `localModel` to both
`/api/dictation/status?provider=local` and the WebSocket, so the model selected in
**Settings → Voice** applies to Telegram voice notes. With a sidecar URL, both calls go to
the GigaAM v3 sidecar, whose status supplies `activeModel: gigaam-v3-e2e-rnnt`. If the
sidecar is unreachable or reports no model, the service falls back to the OpenChamber target
with its selected model.

An unavailable status is mapped to a user-facing reason
(`model_download_in_progress` with its percentage, `models_missing`,
`model_download_failed`, or a generic STT unavailable) and the voice note is not downloaded.
Telegram file reads are retried at the client: a transient `getFile`/`downloadFile` failure
(network, timeout, 429 or 5xx) gets two more attempts with exponential backoff (1 s, 2 s),
and a 429 waits for Telegram's `Retry-After` (capped at 60 s). A 4xx, an invalid path, a
missing token and an oversized file are final. When the download still fails, `handleVoice`
replies `Could not download the voice note from Telegram. Try again.` with the existing type
fallback, and the service log records the original code, HTTP status, transient flag and a
redacted description. The bot token is part of the download URL and is never logged.
The WebSocket protocol is the same one the OpenChamber web client uses: `start` with
`audio/pcm;rate=16000;bits=16` and the selected local model, numbered base64 PCM chunks,
then `finish`; the final message carries the text. The socket uses no Origin header (Node's
global WebSocket), which the local passwordless route accepts.

`ffmpeg` is required because Telegram voice is OGG/Opus and the socket only accepts PCM16.
It reads stdin, writes stdout, never touches disk, and is overridable with `FFMPEG_PATH`.
The voice note is not persisted. `handleVoice` in the command layer applies the allowlist,
rate limit and lead gate; a failure is a normal reply, never a thrown update handler.
The selected-model settings read is loopback and only `sttLocalModel` is used; the settings
response is not logged or stored. The sidecar is a separate local service and has no
authentication, so it must stay on loopback.

### 4.7 Lead Desk

```
/cc Lead ── GET /api/lead (CC service) ── GET /api/session[/:id] (app) ── metadata.openchamber.lead.digest
        │
        ├─ selected lead (shared with the CC page) ── title, Suggestions, News, Now, Needs you
        ├─ Use: … ── POST /api/lead { sessionId } ── same selection
        └─ Open lead / Copy id, Refresh, Back, Close
```

Chamber Control reads the app's session list and keeps only the lead digest metadata; the
menu renders it read-only. The default is the user's main lead (`workTitle.by === "user"`),
then a pinned lead, then the most recently updated digest lead. The Telegram lead and every
other digest lead are `Use: …` candidates. The selection is `state.lead.sessionId` in CC and
is shared by both surfaces. No model call is made, no digest is written, and the lead session
is only opened, never changed. A digest-less session is refused with `404 LEAD_NOT_FOUND`.

### 4.8 Photos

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
POST /api/session/<leadId>/prompt?directory=<dir>
     files: [{ uri, name }], text: caption or default
        │
        ▼
ack: Photo/Image sent to <lead>
```

The app prompt API is the same `/api/session/:sessionID/prompt` route the web client uses;
its `files` entries are `{ uri, name }` and accept a server `file:` URL or a `data:` URL.
The service does not use `sessions.send` for photos and never degrades an image to a text
path. The lead's directory is read from `GET /api/session/:id` and sent both as the
`directory` query and `x-opencode-directory` header. A missing lead, an unavailable app,
a refused prompt and a size failure are normal replies, not thrown updates.

Album items arrive as separate Telegram updates; each is processed and noted as an album
item rather than buffered, so a crash cannot lose the whole group. A non-image document is
ignored. The temp file is local; download caps and the one-hour prune bound it.

### 4.9 Work view

```
/status, /sessions (user-initiated)
        │
        ├─ listSessions(withStatus) ── OpenCode active ids ── pending forms ── registry
        │
        ├─ GET /api/crew/workers          (optional CC)
        ├─ GET /api/crew/tasks?status=running,queued
        │
        ▼
one message: lead header line
             Crew: workers, current task, queued tasks, last update
             Busy / waiting sessions: ids, pending counts, project, updated
```

`/status` and `/sessions` now build a work snapshot from `listSessions` and the optional
Chamber Control client. The lead is rendered once as a header line and is excluded from the
busy/waiting list; idle sessions are not listed. Crew data comes from the workers endpoint
(the active task id, status and last report) plus the crew tasks endpoint (running and
queued titles). A missing or failing Chamber Control client yields `Crew unavailable` and
the commands still show busy/waiting sessions, so they never fail as a whole. `/sessions`
also stores the shown session ids in `lastSessionLists` for the deletion cleanup. The work
view is command-only: it does not register session events, alter the lead binding or push
anything. `/digest` remains lead-scoped, and event cards stay lead-only.

### 4.10 Voice status card

```
GET /voice-config (bearer)  ── voice.configInfo()   url, source, stored, envSet, defaultUrl
POST /voice-config (bearer) ── { url: string|null }
        ├─ normalize              http(s), no userinfo/query/hash, ≤300 chars
        ├─ store.setVoiceSttUrl   extension state (safe store flush, no hand edits)
        └─ voice.setSidecarUrl    applied live; next status/health/transcribe uses it

GET /voice-status (bearer) ── voice.statusInfo()
        │
        ├─ GET <sidecar>/health            saved URL, else VOICE_STT_URL, else 127.0.0.1:8077
        │    └─ up, model, uptime, latency, down reason, source
        ├─ resolve target                  sidecar status or OpenChamber selected model
        │    └─ sidecar down ── OpenChamber fallback (configured sidecar)
        └─ last transcript                 in memory: text (≤1000), at, model, target, duration
```

The URL order is `setting → VOICE_STT_URL → default`. `POST /voice-config` with `url: null`
(or an empty string) clears the saved value; the env URL then applies again. The saved value
lives in `state.json` under `voiceSttUrl`/`voiceSttUrlSetAt` and is written only through the
service's `Store`, never by editing the file under a live service. On start the service
loads state and applies the saved URL before serving requests.

The panel **Voice / STT** card refreshes on open, on visibility, every 30 seconds and with
its **Refresh** button. It shows the sidecar state (including `configured: false` while the
default port still answers), the URL source (saved here, `VOICE_STT_URL`, or default), the
sidecar model and uptime or down reason, the active target and model, and the last
transcript. The URL field saves through `POST /voice-config`; **Clear** removes the saved
value. The transcript is captured inside `voice.transcribe()` after a successful note,
truncated to 1,000 characters and kept only in memory; it is never written to state or disk
and clears on restart. Both routes are bearer-protected and return no bot token or secret;
the sidecar URL is redacted of userinfo, query and hash before display.

### 4.11 Crew completion wakes

```
POST /crew-notify (bearer) ── { enabled: boolean }
        ├─ store.setCrewNoticesEnabled   false stops polling; true reseeds
        └─ poll now when enabled

every 45 s (TELEGRAM_DESK_CREW_NOTICE_INTERVAL_MS, min 5 s)
        │
        ├─ cc.crewTasks({ status: 'done,failed', limit: 100 })
        │      └─ CC down ── record lastError, silent retry, no crash
        ├─ first successful poll ── seed cursor past every finishedAt, wake nobody
        ├─ later poll ── tasks finishedAt ≥ cursor, id not in notified, ≤ 7 days old
        │      ├─ no lead ── consume the batch silently, Crew keeps the reports
        │      └─ host.sessions.send(leadSessionId, onePrompt) ── one wake per batch
        └─ mark notified: cursor + task ids + wake counter persisted in state.json
```

One prompt lists every task in the batch: id, title, the canonical `Workers: A, B`, the
outcome and duration, and the report summary clipped to 500 characters. It tells the lead to
read `crew report <taskId>` when needed, then tell the user in its own words what finished,
and to include proof photos only if useful. Failed tasks are included with `Outcome:
failed`. A Crew task in `review` is not `done`, so it stays out of the poll; QA review tasks
(`reviewOf`) are skipped explicitly. The lead is woken for a `done` task with
`review.status === 'accepted'`, a `done` task with `task.notify === true` and no rejected
review (even when review is `disabled`, `skipped` or absent), or a `failed` task with
`review.status === 'escalated'`; a rejected review is never a done wake. Legacy done tasks
without a review field, `--no-review`/`disabled` or skipped reviews without `notify`, and
raw executor failures with `review.pending` are excluded. The accepted prompt shows
`Review: accepted` and `Workers` with QA; a notify-only task shows `Review: none (notify)`;
an escalation carries `Review: escalated · reject` and the QA findings. There is no outbox
call and no direct chat message: only the lead talks to the user, so the raw worker report
never reaches Telegram. The send uses the same host
`sessions.send` path as a plain Telegram message; a failure records `lastError` and leaves
the tasks unmarked so the next poll retries. The watermark suppresses duplicates across an
overlapping poll and a restart; a task finished after the last check is caught up once. A
missing lead is silent and consumes the batch, so binding a lead later does not replay a
backlog. The panel toggle **Wake lead on Crew task completion** is stored as
`crewNotices.enabled` (default on); `/status` prints `Crew task wakes: on|off`.

### 4.12 Outbound photos from a lead reply

```
turn-finished content.reply
        │
        ├─ extractReplyMedia        ![alt](target) and <img src>, nothing else
        │    ├─ local path          inside temp/opencode, ~/Documents/Projects,
        │    │                      or the lead session dir; realpath; ≤10 MB;
        │    │                      JPEG/PNG by magic bytes
        │    ├─ https URL           no credentials
        │    └─ refused embed       stays as "🖼 alt — image not sent: reason"
        ├─ formatTurnFinished       on the stripped text (no image markup)
        └─ outbox item              photos[], caption/captionPlain or normal parts
                 │
                 ├─ 1 photo      sendPhoto (caption on it when it fits)
                 ├─ 2–10 photos  sendMediaGroup album
                 ├─ >10 photos   albums of 10, caption only on the first
                 └─ no caption   text/rich parts after the photos
                      └─ image-only reply ── photos only, no caption or heading
```

A caption rides on the first photo only when the whole card's plain text is at most 1,024
characters; otherwise the existing text path runs after the photos. An image-only reply
(stripped text empty) sends the photos alone: no caption and no bare “finished” heading
message. `store.addOutbox` persists the photo inputs, the caption and a `sentMedia` flag, so
an outbox retry after a text failure does not upload the album twice. `sendPhoto`/`sendMediaGroup` are multipart
calls with the same `TelegramError` mapping as JSON calls, so the outbox keeps 429 backoff
and transient retries. Every returned message id is recorded with the session route, so a
reply to any album item still reaches the lead. Files are not copied; the client reads the
validated path at send time. The scanner only looks at explicit embeds, never at the
filesystem at large.

### 4.13 Emoji reactions

```
message_reaction update
        │
        ├─ primary chat? + allowlisted human user? ── no ──▶ ignore
        ├─ added = new_reaction − old_reaction
        │    └─ empty (removal / no-op) ─────────────────▶ ignore
        ├─ dedupe chat:message:user:emoji (state.reactions, 7 days)
        ├─ target = permissions | forms | menuRefs/Prompts | messages by chat+message
        ├─ exactly one added emoji and a yes/no decision?
        │    ├─ permission open, belonging to the current lead
        │    │    └─ answerPermission(allow|deny), edit the card
        │    ├─ form with one visible field: boolean or 2 options with
        │    │  exact yes/no labels
        │    │    └─ chooseOption(...) → refresh or auto-submit, edit the card
        │    └─ anything else ────────────────────────────▶ forward
        └─ not answered ──▶ host.sessions.send(lead,
                              "Пользователь отреагировал 👍 на <target>.")
```

`getUpdates` asks for `message`, `callback_query` and `message_reaction`. Only additions
matter: a removal, an unchanged pair or a duplicate key is ignored. A reaction can answer
only an open card that belongs to the current lead and only an exact yes/no emoji
(👍 ✅ ❤️ 👌 / 👎 ❌). Closed cards, three-or-more-option questions, unknown labels,
menus, ordinary messages and custom emoji are not guessed; they become one prompt to the
lead. The forward uses the normal `sessions.send` path, never the outbox, so only the lead
talks to the user. The dedupe table is capped and pruned with the other state maps.

### 4.14 Outbound mockup media API

```
lead ── POST /media (service bearer + lead-only token)
        │
        ├─ token = settings media-token, else data-dir/media-token
        │    └─ missing/wrong ──▶ 403 MEDIA_LEAD_ONLY
        ├─ bot token from integration settings ── missing ──▶ 503 NO_TOKEN
        ├─ target = state.primaryChatId ────────── missing ──▶ 409 MEDIA_NO_CHAT
        ├─ validate every path first (all-or-nothing)
        │    ├─ absolute, realpath, regular file, 1..10, ≤50 MB each, ≤100 MB total
        │    ├─ inside <temp>, <temp>/opencode, ~/Documents, or the lead directory
        │    └─ one failure ──▶ 400, or 413 when any file is over 50 MB
        ├─ JPEG/PNG ≤10 MB ── photo; anything else or larger ── document
        ├─ 1 item        ── sendPhoto / sendDocument (caption on it)
        ├─ 2..10 items   ── sendMediaGroup (caption on the first)
        ├─ optional text ── sendMessage after the images
        └─ every message id ── store.recordMessage(…, kind: 'media', lead route)
```

The endpoint exists because a `question-asked` page or a render page is not delivered to
Telegram. The lead sends the screenshots first, checks the answer, then asks the approval
question; the images and the card arrive in that order. The route is bearer-protected like
every other route; the preferred caller is OpenChamber's guest-service proxy, which adds the
service bearer. The host proxy carries no caller identity, so the second lock is a lead-only
token generated into `<data dir>/media-token` (32 random bytes, mode 0600) or supplied by the
secret `media-token` integration setting. The proxy cannot forward a custom header, so the
lead passes it as `query.mediaToken`; a direct call uses
`X-Telegram-Desk-Media-Token`. The token is never in a `/media` body, a response or a log.
A caller without it gets `403 MEDIA_LEAD_ONLY`, which keeps ordinary guest-proxy callers out;
a same-user worker with shell access can still read the setting or file, so the boundary is
worker isolation/policy, not the token (see Security). `/status.media` reports `tokenSource` (`setting` or `file`) and
`tokenSetting: { present, valid }`, never the token; an invalid short/whitespace setting
logs one warning and leaves the generated file as the source. The bot token still comes only
from the integration settings.

The send is direct, not through the outbox: the caller gets Telegram's result and the
ordering with the following question card is deterministic. A bad path is rejected before
the first upload, so a request never sends half an album because one file was missing. The
accepted bytes are snapshotted at validation; the service re-stats size, mtime, ctime and
inode and re-hashes the file immediately before sending, and a change is
`409 MEDIA_FILE_CHANGED`, not a generic Telegram failure or a 200 with stale bytes. After a successful album, each returned message id is recorded with the
lead session, so a reply to any photo still reaches the lead. If the optional text message
fails after the images, the response is `502 MEDIA_TEXT_FAILED` with `partial: true` and the
image ids; after a text-only request it is `partial: false` with no `sent` object. Photos
and documents share the ten-item album; a document is used when a file is not JPEG/PNG or is
over the 10 MB photo limit. Captions and text are plain, HTML-escaped, capped at 1,024 and
4,096 characters.

### 4.15 Telegram noise filter and typed notifications

```
turn-finished (reply)
        │
        ├─ read newest session messages (OpenCode /api/session/:id/message)
        ├─ find the assistant message matching the reply
        ├─ walk older to its starting user message
        │    ├─ real user ──────────────────────────────▶ normal result card
        │    ├─ "# Crew chat …" ───────────────────────▶ suppressed
        │    ├─ metadata.openchamber.promptedBy/schedule ▶ suppressed
        │    └─ system/synthetic/no history ───────────▶ suppressed (fail closed)
        ├─ reply "NO REPLY" / empty ────────────────────▶ suppressed
        └─ turn-failed ── same origin check ───────────▶ error card only for a real user

POST /notify (lead-only media token)
        └─ {type: started|result|question, text?, images?, requestId?}
             ├─ type label + text, then media (text-only or images)
             ├─ same media target/roots/limits as /media
             ├─ requestId: successful result cached 10 min ──▶ duplicate: true
             └─ failure is not cached; retry with the same id
```

The filter reads newest-first messages and matches the final assistant message by its reply
text; the first user message older than that assistant message is the turn origin. This works
when a user queues another message while the turn is running. If the history cannot be read,
the turn is suppressed rather than guessed: the app still shows everything, and the lead can
send an explicit `/notify` result. `turn-failed` uses the same origin check with no reply
match. Question, permission, page and command replies are separate paths and are unchanged;
the interactive question/permission cards remain the `question` surface.

`/notify` is lead-only through the same `media-token` as `/media` (query via the guest proxy
or header on a direct call) and additionally requires the request's `sessionId` to equal the
bound lead (`NOTIFY_LEAD_ONLY` otherwise, `NOTIFY_NO_LEAD` with no binding). It sends
`🚀 Started`, `✅ Result` or `❓ Question` followed by the text, then any images through
`media-out`; image paths and limits are identical to `/media`. `requestId` is optional and
stored in the service state, so a successful retry is idempotent across restarts; a failed
send is retryable with the same id. The CLI wrapper is `scripts/notify.mjs` and reads the lead
id from `OPENCODE_SESSION_ID` or `--session`.

### 4.16 openui-lang screenshots

```
outbound text / part / caption / rich markdown
        └─ extract openui-lang fences
             ├─ no fence ─────────────────────────────▶ unchanged
             ├─ fence ── parser ── dark HTML snapshot ──▶ system Chrome/Edge over CDP
             │                                    └─ 720 CSS px @2x PNG
             │                                         └─ cache by sha256(program)
             └─ parse/render/CDP/timeout failure ────▶ warning + text without the fence
```

The Telegram client is wrapped once in `createDeskService`, so result, question, permission,
started, `/notify`, lead albums, command/menu, test and callback text all pass through the
same point. `service/lib/openui-lang.js` extracts the fences (multiple blocks are supported;
an empty block is removed without an image; an unterminated fence runs to the end of the
message), `openui-render.js` renders the documented components as escaped HTML on the dark
theme, and `openui-shot.js` screenshots it through the installed Chrome or Edge over CDP. No
browser package or new npm dependency is added. The PNG is cached in `<data dir>/openui-cache`
(the in-memory and disk caches both respect the cache limit) and shown as a photo; Telegram
may recompress a photo, while the local render remains a PNG.

The turn formatter splits around a fence, never through it: a program longer than a Telegram
part is kept in one oversized part, and the wrapper strips it there. This is what prevents the
old split leak where part 0 ended with an opening fence and parts 1–2 carried `root = ...` as
plain text. Text and images are combined as follows: a text reply that fits becomes the
screenshot album caption (at most 10 images per album); longer text is sent after the album.
A photo or album caption is cleaned and the screenshots follow in the same album. A document
caption is cleaned and the screenshots are sent first. A rich reply containing a fence is
never sent as rich markdown: the outbox drops it to the HTML parts path, which the wrapper
turns into media plus text. An edit cannot attach media, so `editMessageText` sends a new
screenshot message instead of editing the old one. A block-only reply with an inline keyboard
still sends the keyboard in a short follow-up message. Each block and the batch are bounded at
about 2 s; a missing browser, CDP error or timeout drops that block, logs a warning and still
delivers the text. The program itself is never sent to Telegram.

## 5. Security

- **Loopback only.** `server.listen(port, '127.0.0.1')`. No `0.0.0.0`.
- **Bearer everywhere.** Every route, including `/health`, compares
  `Authorization: Bearer <OPENCHAMBER_SERVICE_TOKEN>` in constant time.
- **Allowlist.** A message or callback is processed only when `from.id` or `chat.id` is in
  the effective allowlist (settings + paired IDs). Unauthorized messages are ignored;
  unauthorized callbacks are acknowledged and dropped. A reply to a menu prompt re-checks
  the allowlist at reply time, so a chat unpaired after the prompt appeared cannot run it.
  A reaction is stricter: it must come from the primary chat and the reacting user id must
  be in the effective allowlist; bots, other chats and anonymous channel reactions are
  ignored.
- **Pairing.** Codes are 8 characters, 10-minute TTL, one use, private chats only, limited
  attempts per chat. A new pairing also sets the primary event chat if none exists.
- **Token isolation.** The bot token lives only in the integration secret setting and
  service memory. It is never written to state, never returned by `/status`, never logged,
  and never accepted by `/media`; the logger redacts `123456:AA…` patterns and `Bearer`
  values. Media log lines carry only counts, bytes and the chat id, never paths.
- **Media auth.** `/media` and `/notify` additionally need the lead-only token: the secret
  `media-token` integration setting when set, otherwise `<data dir>/media-token` generated
  with 32 random bytes and mode 0600. The guest proxy cannot carry a custom header, so the
  lead passes it as `query.mediaToken`; a direct call uses `X-Telegram-Desk-Media-Token`.
  The token is compared in constant time, is never put in a `/media` body, response or log,
  and a missing/wrong token is `403 MEDIA_LEAD_ONLY`. The host guest proxy and the agent-tool
  endpoint expose no verifiable caller session, so this is a shared-secret barrier, not
  identity or OS isolation: a worker with same-user shell access can read the file or the
  setting and send. The boundary is worker isolation/policy; the token is not proactively
  shared, and a fixed setting relocates the secret to OpenChamber's `guest-auth.json` (also
  plain text), not a hard boundary.
- **Media paths.** `/media` accepts absolute local files only, resolves symlinks and
  junctions, and requires the real file to stay inside the raw temp folder, the temp opencode
  folder, `Documents` or the lead session's directory. A filesystem root is never added. It
  rejects URLs, directories, empty files and anything over the document/total caps before
  the first Telegram call.
- **HTML and rich text.** Text in ordinary messages is HTML-escaped before
  `parse_mode: "HTML"`; a Telegram parse error triggers one plain-text fallback. A finished
  turn's reply goes as a Telegram rich message (`sendRichMessage`, Markdown) when it fits;
  a refusal falls back to escaped HTML parts.
- **Length.** Ordinary messages are capped under Telegram's 4096 limit; a reply that does not
  fit a rich message (32,768 characters) is split into parts at line boundaries. Option
  labels, session titles and error messages have their own caps.
- **Idempotency.** `callback_query.id` is recorded before its effect is acknowledged.
  Update IDs and event IDs are deduplicated. Refs are single-use where the action is
  terminal (permission answer, submit, dismiss). Menu action refs are marked started before
  the CC request; destructive menu actions require a confirmation screen.
- **CC token isolation.** The app-proxy path never needs the CC token. The loopback fallback
  reads `runtime.json` into memory, uses it only as a local bearer, and never writes it to
  state, messages or logs. CC error bodies go through the same redaction as other errors.
- **Rate limits.** Per-chat command and callback token buckets; per-session and global
  notification cooldowns when no lead is bound; outbox pacing. The bound lead bypasses the
  notification cooldowns. Telegram 429 `retry_after` is honoured. OpenChamber
  also limits a service to 60 prompts an hour; `/new`, plain messages to the lead and replies
  share that budget.
- **No transcript logs.** Logs contain IDs, types and error codes, not message bodies or
  form answers. The outbox is the only place with rendered text, and it is pruned. Open
  form answers are persisted so a button or text reply still works after a restart; the
  data folder is removed with the extension.

## 6. Commands and notifications

| Command | Behaviour |
|---|---|
| `/start [code]` | Pair, or explain how to pair |
| `/status` | Work view: one lead header line, Crew workers with current/queued tasks, other busy/waiting sessions; CC optional |
| `/sessions` | The same work view with numbered session IDs and up to three queued tasks per worker; lead stays one header line |
| `/new <task>` | Start a session with `sessions.start` and send the task; refused when a lead is bound |
| `/digest` | Counts, pending requests, and events since the last digest |
| `/questions` | Open the Questions screen: pending questions from the lead, the existing answer view and an empty state |
| `/cc` | Inline Chamber Control menu (Now, Questions, Crew, Pulse, Lead); user-initiated, allowed with a lead, no session event cards |
| Voice note | Local STT (status gate → ffmpeg → dictation WebSocket) → `sessions.send` to the lead; a clear reply on any failure |
| `/help` | Command list |
| Reply to a bot message | Answer an open form field, or send text to the mapped session; with a lead, text goes to the lead. Ordinary replies carry a compact quote (`↪ В ответ на: …`, ≤200 chars) or the target message id when it has no text; form answers stay raw |

`/new <task>` calls `sessions.start` with the task and the directory of the most recent
top-level session: a service gets no context directory from the host, and `session.create`
validates the directory. If no session or project is known, the command says so. The new
session is recorded in the local registry as busy and watched, so `active` notifications
include it. The confirmation says “The task was sent.” and is entered into the message route
table, so replying to it continues the session; no reply-hint footer is appended.

Notification modes (checked only after the lead gate):

- `all` (default) — every top-level turn finish/failure, after the mode checks; the bound
  lead bypasses the cooldowns below.
- `active` — only sessions that asked a question, requested a permission, were messaged
  from Telegram, or had a Telegram reply in the last 24 h.
- `off` — no turn notifications.

When `leadSessionId` is set, the gate applies first, so none of these modes can leak another
session. A paused binding (`leadPaused` with no id) ignores all session events until the
panel binds a new lead.

Without a lead, a session finish is additionally suppressed for 20 s per session and 10 per
minute globally. With a lead bound, that lead bypasses both limits: it is the only session
that can deliver, so suppressing it would only hide the user's chosen session. Outbox pacing
and Telegram 429 `retry_after` still apply. The event is still recorded in `/digest` even
when a mode or a remaining gate suppresses it.

A finished turn is one Telegram rich message with the agent's Markdown when the reply fits
the 32k rich-message cap; otherwise, or when Telegram refuses the rich message, the same
reply goes as HTML parts under 3,900 characters each. Every part is mapped back to the
session, so a reply to any part continues it. No reply-hint footer is appended to the
message or to the `/new` confirmation; the confirmation keeps only “The task was sent.”

## 7. Test plan

- Unit: callback data, allowlist/pairing, store persistence (including the lead binding and
  pause), formatting and escaping, rich replies and part splitting, Telegram client (mocked
  fetch), host client, OpenCode client, form engine, command router (including `/new` start
  and fallback, and lead-scoped commands/replies), event policy (lead gate, delete/archive).
- Startup lead validation: a lead confirmed missing by a complete list plus a host 404 is
  cleared, paused and noticed once with no auto-selection; a lead confirmed archived by the
  raw OpenCode record is cleared and noticed with archived/offline wording even when the host
  resolves it; a host-resolved session not confirmed archived is kept silently; transient
  failures, an empty list, a host 404 and an unreadable archive record keep the binding; a
  bind during the in-flight probe survives; a restart while paused sends no second notice;
  no primary chat skips the notice without failing.
- OpenCode client: `findArchivedSession` returns an archived record that `listSessions` hides.
- Chamber Control client: app-origin discovery order, string-body proxy envelope, loopback
  fallback from `runtime.json`, target error mapping, unavailable/not-ready probe, no runtime
  token in errors or logs.
- Chamber Control menu (mocked CC client): the Now/Questions/Crew/Pulse/Lead main menu and
  the hidden legacy screens render; every button is a short opaque ref; Questions list,
  detail answer, text answer and empty state; permission allow once/deny; simple question
  option answer; page question text answer; complex form read-only; queue pause/resume and
  approve/retry/cancel; crew pause/resume/report/registry-only remove and force remove;
  pulse stop/retry/send/snooze/resolve; ledger paging and search; find prompt with grouped
  sessions/inbox/tasks/ledger results, empty state and a partial-source failure; away;
  policy read-only; TTL expiry; action ref idempotency; destructive confirmations;
  unavailable and not-ready cards; no CC token in state, messages or logs.
- Menu + lead integration: `/cc` opens for an allowlisted chat while a lead is set and sends
  no session events; `/questions` opens the Questions screen; menu callbacks do not change
  the lead; a non-lead event stays gated;
  an unauthorized chat is ignored and its forged callback is refused. A menu prompt reply
  after unpaired/allowlist removal makes no CC call and sends nothing; an allowed reply
  still works with a lead.
- Reply context: a reply to a normal bot message forwards `↪ В ответ на: <quote>` plus a
  blank line and the reply; a media target without text forwards
  `↪ В ответ на сообщение #<id>`; a reply to an open form answers the form with raw text and
  no quote; unauthorized chats are ignored; quote text is capped at 200 characters.
- Reactions: `allowed_updates` includes `message_reaction`; an exact yes/no emoji allows or
  denies an open permission and answers an unambiguous two-option or boolean form through
  the normal answer path with the card edited; ambiguous options, unclear labels, a closed
  card, a menu, an ordinary message and a custom emoji are forwarded to the lead; removals,
  duplicate old/new pairs and duplicate dedupe keys are ignored; a reaction from another
  chat, a bot or a user outside the allowlist does nothing.
- Mockup media API: one image as a captioned photo plus a following text message; two and
  ten images as one media group with the caption on the first; a missing file or an outside
  path fails before any Telegram call; an image over 10 MB becomes a document; a file over
  50 MB is a per-file `413`; more than ten images is refused; a Telegram refusal maps to
  `MEDIA_TELEGRAM_FAILED` with `telegram.status`; a text failure after the images is
  `MEDIA_TEXT_FAILED` with `partial: true`, while a text-only failure is `partial: false`
  with no `sent`; a file changed after validation is `409 MEDIA_FILE_CHANGED` after a
  re-stat and SHA-256 re-check, and the accepted bytes are snapshotted; a file changed during
  send cannot replace that snapshot; a missing media token is `403 MEDIA_LEAD_ONLY`; a short,
  too-long, whitespace-only or internal-whitespace setting warns and is reported in
  `/status.media` while the file remains the source (leading/trailing whitespace is trimmed;
  internal whitespace is invalid); `/status.media.tokenSetting` covers
  absent, invalid and valid settings; a missing bot token is `NO_TOKEN`; raw temp,
  temp/opencode, Documents and the lead folder are allowed roots; the route is
  bearer-protected and a reply to a sent image reaches the lead. The `send-mockup.mjs` e2e
  test sends two images through a fake host-proxy envelope with `--token-file` and checks
  `sendMediaGroup` album delivery, the caption on the first item, the text follow-up and both
  message routes. A separate real-client test asserts `media[0].caption`/`parse_mode` and no
  caption on `media[1]` in the multipart form itself.
- openui-lang screenshots: fences are extracted (multiple blocks, empty blocks, unterminated
  fences, malformed programs), the parser accepts newline statements, references, nested calls
  and objects, the renderer escapes every string and draws each documented component (tabs show
  the first panel, details are open, charts are SVG), the browser test produces a 720 CSS px @2x
  PNG without a skip, the sha256 disk cache is reused and capped, a per-block and batch timeout
  drops only the screenshot, a long fence stays atomic through the outbox split, and every
  outbound path (text, photo, album, document, rich, edit, keyboard, result/question/started/
  permission, `/notify`) delivers the clean text and never the program. A renderer failure
  still sends the text; an unterminated fence is stripped through the same split.
- Noise filter: a real user-started turn forwards; Crew chat, worker promptedBy, scheduled,
  system/synthetic and unreadable-history turns suppress; `NO REPLY` and empty replies
  suppress; a queued newer user message does not replace the turn start; duplicate events do
  not send twice; question/permission cards are unchanged. Typed notify: started/result/
  question labels, images with result, invalid type `400`, requestId dedupe after success
  and after a service restart, lead-session `403`/`409`,
  retry after an error, and lead-token `403` without a token.
- Smoke: real loopback HTTP service + fake Telegram API + fake host callback; bind a lead
  through `POST /lead` and assert non-lead events/callbacks are ignored, commands and
  replies target the lead, `/new` is refused, the binding survives a restart, deleting the
  lead pauses delivery with a notice, and lead state survives another restart; post a
  `question-asked` event, extract the inline button, feed it back as a Telegram update,
  assert `sessions.answerForm`; run `/new` without a lead and assert `sessions.start` and
  the confirmation route; assert the token appears in neither state, status, sessions,
  Telegram payloads nor logs; assert an unauthorized chat is ignored.
- Manifest: `parseManifestJson` from `@openchamber/sdk` plus the packaged files the host
  checks at install.

A real-token smoke checklist is in `docs/smoke-test.md`.
