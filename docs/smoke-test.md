# Real-token smoke test

Use this checklist once after installing the extension. It exercises real Telegram, real
OpenChamber and real OpenCode. Keep the bot token out of chat: put it only in the integration
settings or in a local environment variable for the small script.

## 0. Prerequisites

- OpenChamber `>= 2.7.0` with the extension installed and approved.
- The **local service** approved. The approval dialog lists service, network, transcript,
  session control, session answers and OpenCode reads.
- A bot token from @BotFather.
- The token saved in **Settings → Integrations → Telegram Desk → Bot token used by the
  service**. Do not use the API token/Connect controls.
- `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` available locally for the connectivity script
  (optional but useful).
- Optional for `/cc`: **Chamber Control** installed and approved on the same OpenChamber
  server, with its service ready. The menu lists its Now, Questions, Crew, Pulse and Lead
  views. It is safe to open the read-only sections first; `/questions` opens the pending
  questions directly.

Quick API check:

```powershell
$env:TELEGRAM_BOT_TOKEN="<local token>"
$env:TELEGRAM_CHAT_ID="<numeric chat id>"
npm run smoke:telegram
```

Expected: the bot username printed, one message delivered, no token in the output.

## 1. Pair

1. Open the Telegram Desk rail panel.
2. Confirm the header says **connected** and shows `@your_bot`.
3. Press **Create pairing code** and copy the code.
4. In a private chat with the bot send `/start ABCD-2345`.
5. Expected: “Paired.”; the panel allowlist shows the chat with a `paired` tag and an
   `events` tag (the primary chat).
6. Send `/help`; expected: the command list.
7. Press **Send test message**; expected: one test card in Telegram.

### Telegram lead

1. Open the panel's **Telegram lead** card. Expected: the session picker lists the sessions
   from `/sessions`, and the card says no lead is set.
2. Select the session you want to drive and press **Use as Telegram lead**. Expected: the
   card and `/status.lead` show that title and id.
3. Send `/status` and `/sessions`; expected: one lead header line, then Crew workers with
   their current/queued tasks and other busy/waiting sessions with IDs — not only the lead.
4. Finish a turn in another top-level session; expected: no Telegram notice, and the
   panel's ignored count grows.
5. Send `/new test task`; expected: a refusal that names the lead and points to a plain
   message.
6. Send a plain message `hello`; expected: “Sent to …” for the lead.
7. Delete or archive the lead in OpenChamber; expected: its open cards close, a notice
   “Telegram lead removed … Choose a new lead” arrives, and further events from other
   sessions stay silent. The panel shows the lead as paused.
8. Choose another session; expected: delivery resumes for it only.
9. Restart OpenChamber; expected: a lead that still exists survives the restart with no
   startup notice and stays active.
10. Pause the extension (or stop OpenChamber), delete or archive the current lead while the
    service is not running, then resume/start it. Expected: after startup the panel shows
    delivery paused, and exactly one notice arrives — “deleted or archived while the service
    was offline” for a deletion, “archived while the service was offline” for an archived
    session — telling you to choose a new lead. Nothing is selected automatically.
11. Restart again; expected: the paused state stays and no second notice arrives.

## 2. Question

1. Open a session in OpenChamber.
2. Ask the agent for a question with two options, for example:
   “Ask me which branch to use, with two choices: main and dev, then wait.”
3. Expected: a Telegram card titled with the session and the form title, with `main`,
   `dev` and `Dismiss` buttons.
4. Press `dev`.
5. Expected: the card edits to “Answer sent to OpenChamber”; the OpenChamber form shows the
   answer and the session continues.
6. Press the same button again. Expected: no second answer (already handled / card closed).

### Answered in OpenChamber

1. Ask the agent for a question, then answer it in OpenChamber instead of Telegram.
2. Expected: the Telegram card edits to `✖ … Question answered or closed in OpenChamber.`
   when that session starts/finishes/fails its next turn; `/status` `pending.questions` is 0.
3. Leave an open question card, stop the service, answer in OpenChamber, and start 1.17.0.
   Expected: startup asks `sessions.status`, sees an idle session and dismisses the card the
   same way. If the session is `waiting`, the card stays open; if the host call fails, it also
   stays open rather than closing on a guess.

### Multi-field form

If your agent can ask a two-field form (a choice plus a text field):

1. Press the choice; expected: the card shows a ✓ for the choice.
2. Reply to the card with the text value; expected: the card updates.
3. Expected: a **Submit answer** button; press it.
4. Expected: the card edits to the submitted summary and the session continues.

### Page question

If the agent opens an answerable page:

1. Expected: a notice that pages cannot be answered from a service.
2. Reply to the notice with a sentence; expected: the text reaches the session via
   `sessions.send`, which closes the page and continues the turn.

### Mockup images before an approval card

1. Bind a Telegram lead. Confirm TD generated
   `%USERPROFILE%\.config\openchamber\guest-data\telegram-desk\media-token`; do not print it.
   Capture two PNG mockups: one in raw `%TEMP%`, one in `%TEMP%\opencode`.
2. Call the media endpoint with `node scripts/send-mockup.mjs`, or through the guest-service
   proxy with `query.mediaToken`, as in `docs/mockup-approval.md`.
3. Call `/media` through the proxy **without** the token. Expected: `403`, code
   `MEDIA_LEAD_ONLY`, and no Telegram message. This is the worker path.
4. Expected for step 2: the two images arrive as one album in the primary chat, `Mockup` is
   the caption on the first item, and the JSON answer has `ok: true` and two `messageId`
   values. Reply to either album item; expected: the reply reaches the lead.
5. Now ask the agent's approval question. Expected: the question card arrives after the
   images; the images stay above it.
6. Repeat with one image; expected: `sendPhoto` (not a group). Repeat with ten; expected: one
   album with ten items. Repeat with a file under `Documents`; expected: accepted.
7. Repeat with a missing path, a path outside raw temp / Documents / the lead folder, and
   eleven images. Expected: `400`, a list of the failed paths where relevant, and no new
   Telegram message.
8. Repeat with a PNG over 10 MB. Expected: the image arrives as a document file, and the
   response `images[0].kind` is `document`. Repeat with a file over 50 MB; expected: `413`,
   code `MEDIA_TOO_LARGE`, nothing sent.
9. Clear the bot token in the integration settings and call again with a valid media token.
   Expected: `503` with `code: "NO_TOKEN"` and no Telegram call. Restore the token.
10. Save a fixed **Lead-only media token** in the integration settings. Expected: the old
    generated file token gets `403`, the setting value works. Clear the setting and restart;
    expected: the generated file token works again.
11. Send `text` without `caption`; expected: the images (if any) arrive first, then one text
    message. Send both; expected: the caption on the first image and the text after it.

### Reply context

1. Reply to a normal finished-turn notice with “one more thing”. Expected: the session
   receives `↪ В ответ на: <a one-line excerpt of that notice>` followed by a blank line and
   `one more thing`; the bot answers “Sent to …”.
2. Reply to a photo or an album item that has no text or caption. Expected: the session
   receives `↪ В ответ на сообщение #<message id>`, a blank line, and the reply.
3. Reply to an open question card. Expected: the form field is answered and no quote prefix
   is sent as a separate message.
4. Reply from a chat outside the allowlist. Expected: no host call and no reply.

## 3. Permission

1. Trigger a tool that needs approval, for example ask the agent to run a harmless command
   with the permission policy set to ask.
2. Expected: a permission card with **Allow once** and **Deny** only.
3. Press **Allow once**.
4. Expected: the card edits, the tool runs in OpenChamber, and the turn continues.
5. Repeat and press **Deny**; expected: the agent receives the refusal.
6. Answer the same request in OpenChamber first, then press the stale Telegram button.
   Expected: the card says the request was already settled; no second answer.

### Emoji reactions

1. Ask the agent for a question with exactly two options labelled Yes and No, then react
   to its card with 👍. Expected: the card edits to “Answer sent to OpenChamber”, and the
   session receives Yes.
2. Trigger a permission request and react with 👎. Expected: the card edits to “Denied”
   and the agent receives the refusal.
3. React to the same two cards with 🔥 or react to a card with three options. Expected:
   no automatic answer; the lead receives one compact prompt naming the emoji and the card.
4. Add 👍 and then remove it, or repeat the same reaction. Expected: no second action and
   no second prompt.
5. React from another chat or from a non-allowlisted account. Expected: nothing happens.

### Session deletion

1. Use a disposable session with an open question or permission card, then delete it in
   OpenChamber.
2. Expected: the session disappears from `/sessions` immediately, and the card edits to
   “The session was deleted in OpenChamber.”
3. Press the old button. Expected: no answer is sent and the host is not called.
4. Reply to the old card. Expected: a clear “Session not found” error; the text is not
   routed to another session.

## 4. Turn notifications

1. Keep the default `all` mode, start a turn with a real user message in the app or Telegram,
   and let it finish.
2. Expected: the agent's full reply, not an excerpt. A reply that fits arrives as one rich
   message with its Markdown rendered (bold, code, links, tables); the full text is present.
   A turn started by a Crew chat (`# Crew chat …`), a worker prompt, a scheduled task or a
   system message must not reach Telegram; `NO REPLY` and an empty reply are suppressed.
3. Ask the agent for a reply longer than 4,000 characters. Expected: several messages, each
   mapped to the session; the last one carries the end of the reply. No “Reply to this
   message to continue the session.” footer is appended. Reply to any part with a
   follow-up; expected: the text reaches the session.
4. Switch to `active`, send a plain message to the lead so the session becomes active,
   finish it, and confirm the notice still arrives.
5. With the lead bound, finish two turns in quick succession (or send two `turn-finished`
   events for the lead within 20 s); expected: both notices arrive and neither is recorded
   as `per-session cooldown`. Without a lead, finish two quick turns from the same
   top-level session; expected: the old 20-second per-session cooldown still keeps the
   second notice out.
6. Switch the panel mode to `off`; finish another turn; expected: no message. `/digest`
   still records the event.
7. Switch to `all`; finish a session that was never touched from Telegram; expected: a
   notice.
8. Send a Telegram reply to the lead and let it finish. Expected: the answer is forwarded
   (this is a real user turn). Queue another user message while the turn is running; the
   result must still correspond to the first question and no duplicate result arrives.

### Typed notifications

1. From the bound lead session run
   `node scripts/notify.mjs --type started --text "Picked up"` (or pass `--session <leadId>`).
   Expected: `🚀 Started` + text in the bound chat. A different sessionId gets
   `403 NOTIFY_LEAD_ONLY`.
2. Run it with `--type result --text "Done" --image <path> --request-id r1`. Expected:
   `✅ Result` text and the image; repeat the same `--request-id`; expected: no second
   message and the response says duplicate.
3. Run `--type question --text "Which branch?"`. Expected: `❓ Question` + text; the normal
   interactive question/permission cards still work through their own path.
4. Call `/notify` without the media token. Expected: `403 MEDIA_LEAD_ONLY`.
5. Simulate a Telegram busy/error, then retry with the same `request-id`; expected: the
   retry sends once and does not duplicate a successful send.

### Crew completion wakes

1. With Chamber Control installed, a Telegram lead bound, and the panel's **Wake lead on
   Crew task completion** on (the default), dispatch a Crew task and let it finish. Wait up
   to 45 seconds.
2. Expected: **no new Telegram message from Telegram Desk** for the completion; instead the
   lead session gets one prompt that lists the task id, title, `Workers: A, B` (every
   participant), `Outcome: done · <duration>` and a summary clipped to 500 characters, and
   asks it to tell the user in its own words, read `crew report <taskId>` if needed and
   include proof photos only if useful. A failed task appears as `Outcome: failed` with its
   error summary. A task dispatched with `--no-review --notify` instead carries `Review:
   none (notify)`; `--no-review` without `--notify` stays silent, and a rejected review with
   `notify` must not wake as done.
3. Finish two tasks before one poll. Expected: one batched prompt listing both, not two.
4. Restart the Telegram Desk service (or trigger the next poll). Expected: no duplicate
   wake for the same task.
5. On a fresh state with old finished Crew tasks, the first poll only seeds the watermark;
   expected: no backlog prompt. Finish another task; expected: its wake arrives.
6. Turn **Wake lead on Crew task completion** off in the panel. Finish a task; expected: no
   prompt and `/status` says `Crew task wakes: off`. Turn it back on; expected: tasks
   finished while it was off are not replayed, and the next new completion wakes the lead.
7. Clear the Telegram lead. Finish a task; expected: no prompt and no error in the chat,
   and the panel hint says no lead is bound. Bind a lead; expected: no backlog, and the next
   completion wakes it.
8. Stop Chamber Control and wait for a poll. Expected: the bot keeps answering, no crash,
   the panel hint shows the Chamber Control error, and the full reports remain in Crew.
   Start it again; expected: the next poll resumes wakes without duplicates.

### Photos in a lead reply

1. Have the lead finish a turn with a short reply that embeds one local image, for example
   `![proof](C:\Users\Ivan\AppData\Local\Temp\opencode\proof.jpg)`. Expected: one Telegram
   photo, its caption is the reply card (“… finished.” plus the text), and no separate text
   message; the markdown is gone. Replying to the photo reaches the lead.
2. Finish with only an image embed and no other text. Expected: the photo arrives with no
   caption and no separate “finished” heading message; replying to the photo reaches the
   lead.
3. Embed two images. Expected: one album; the caption is on the first item; each album
   message is reply-routable. Embed 11: expected two albums (10 and 1), the caption only on
   the first.
4. Embed an image and a reply longer than 1,024 characters. Expected: the photos arrive
   first without a caption, then the normal text (or rich parts), with the markup removed.
5. Embed a missing file, a file over 10 MB, a non-image file and a path outside the temp
   opencode / Projects / session folder. Expected: one `🖼 alt — image not sent: <reason>`
   line each in the text notice; the turn still finishes and the bot keeps working.
6. Embed an `https://` image URL. Expected: a photo. An `http://` URL, a relative path or a
   URL with credentials is reported as not sent.
7. Send a text-only final reply. Expected: exactly the old behavior, no photo calls.

### Voice / STT panel

1. Open the panel's **Voice / STT** card and press **Refresh**.
2. Expected: the sidecar line says up or down with its URL; the Sidecar source line says
   `default (not set)` when neither the panel nor `VOICE_STT_URL` has a URL, even when the
   default `127.0.0.1:8077` answers. The sidecar model and uptime (or down reason), the
   active target (GigaAM sidecar or OpenChamber local), the active model (for example
   `whisper-large-v3-turbo-int8`) are shown.
3. In **Sidecar URL**, enter `http://127.0.0.1:8077` and press **Save**. Expected: the hint
   says it is saved and takes priority over `VOICE_STT_URL`; the Sidecar source line becomes
   `saved here`; the active target becomes GigaAM sidecar and the model
   `gigaam-v3-e2e-rnnt` on the next refresh. No service or app restart is needed. **Clear**
   returns the card to the env or default URL and the OpenChamber target.
4. With no voice note since the service started, expected: “No voice note transcribed
   since the service started.”
5. Send a voice note with a lead set, then press **Refresh**. Expected: the last transcript
   text, time, model/target and duration. The text is capped at 1,000 characters; no audio
   or transcript is written to disk. Restart the service; expected: the no-transcript state
   returns and the saved sidecar URL survives.

## 5. Commands

- `/new summarize the open TODOs` — expected: “New session started” with its id and project
  and “The task was sent.”, with no “Reply to this message to continue the session.”
  footer; the task starts running in OpenChamber and a finish notice arrives. Reply to the
  confirmation with a follow-up; expected: it reaches the new session.
- `/new` without a task — expected: the usage line; no session starts.
- `/new` when no session or project is known — expected: the reply asks to open a project in
  OpenChamber first; no session starts.
- `/status` — expected: a work view with one lead header line, Crew workers (current task,
  queued tasks, last update) and other busy/waiting sessions with IDs.
- `/sessions` — expected: the same work view, with numbered session IDs and up to three
  queued tasks per worker; the lead appears once.
- With Chamber Control stopped or not answering, `/status` and `/sessions` — expected:
  “Crew unavailable — Chamber Control is not answering …” and the busy/waiting session
  list still appears; no crash.
- Start a Crew task and send `/status` while it runs — expected: that worker is listed as
  busy with the task title, and a second dispatched task appears as queued. When it
  finishes, the worker returns to idle with its last task.
- With a lead set, send a plain message that is not a command and not a reply — expected:
  “Sent to …” and the lead receives it. With no lead, the same message gets the “Send a plain
  message …” hint and nothing is sent.
- Check `GET /api/dictation/status?provider=local` first: voice needs `available: true`.
  With a lead set, send a voice note saying “Hello, this is a voice note test” — expected:
  “🎤 Transcribed: …” with that text and the lead receives it. Without a lead, expected:
  “No Telegram lead” and no transcription.
- With no sidecar URL saved or in `VOICE_STT_URL`, select Whisper (or Parakeet) in
  **Settings → Voice**, set `TELEGRAM_DESK_LOG_LEVEL=debug`, and send a voice note —
  expected: the transcript arrives and the service log says `Voice note transcribed …
  "model":"whisper-large-v3-turbo-int8"` (or the selected model), not the core default.
- Start the GigaAM v3 sidecar (`openchamber-voice`, `127.0.0.1:8077`), save
  `http://127.0.0.1:8077` in the Voice / STT card (or set `VOICE_STT_URL` before starting
  the service), and send a voice note — expected: the transcript arrives, the status reports
  `activeModel: gigaam-v3-e2e-rnnt` and source `saved here` (or `VOICE_STT_URL`), and the
  sidecar log shows `ws final`. No app restart is needed after saving in the panel. Stop the
  sidecar and send another note — expected: it still transcribes through the selected
  OpenChamber model, with a fallback warning in the service log.
- With the local model still downloading (or removed in **Settings → Voice**), send a voice
  note — expected: “still downloading (N%)” or “No local dictation model is installed”, no
  transcript in the lead, and the bot keeps working. Reinstall the model afterward.
- On a machine without ffmpeg, a voice note — expected: “Voice notes need ffmpeg …”; no
  crash and no message to the lead.
- Simulate a dropped Telegram file download (drop the network for a few seconds, or put a
  failing proxy in front of `TELEGRAM_DESK_API_BASE`) and send a voice note — expected: the
  download is retried with backoff and the transcript still arrives. If every attempt fails,
  the reply is “Could not download the voice note from Telegram. Try again.” plus “You can
  type the message instead.”, and the service log has `Voice note download failed` with
  `code`, `status`, `transient` and a redacted description, never the bot token.
- With a lead set, send a photo with the caption “Photo delivery test” — expected:
  “📷 Photo sent …” and the lead receives a real image attachment with the caption, not a
  path in text. Send a second photo without a caption — expected: the default “Photo from
  Telegram.” caption.
- Send two photos as one album — expected: each arrives as an image with “Photo from a
  Telegram album.” (or its caption) and one ack per item.
- Send an image document (JPEG/PNG) with a caption — expected: “🖼 Image sent …” and the lead
  receives the image with its filename. A PDF or other non-image document is ignored.
- Without a lead, send a photo — expected: “📷 No Telegram lead” and nothing reaches a
  session. Stop the local app prompt API (or use a temporary broken app URL) only if testing
  the error path; expected: “📷 Photo not sent”, no crash.
- `/digest` — expected: busy/waiting/idle counts, pending answers and recent turns.
- `/questions` — expected: opens the Questions screen directly, with the pending questions
  and a count, or the empty state; Back returns to the main menu. No session event card is
  created.
- `/help` — expected: names `/questions — pending questions from the lead` and
  `/cc — Chamber Control menu: now, questions, crew, pulse`.
- Open the bot command list (the `/` menu). Expected: `/questions` is present with the
  description “Pending questions from the lead”; `/cc` says “Chamber Control menu: now,
  questions, crew, pulse”.
- `/unpair` in a paired private chat — expected: removed from paired chats; if the settings
  allowlist still contains the ID, the response says it is still allowed.

## 6. Chamber Control menu

Do this after pairing and (optionally) binding a lead. The menu is user-initiated, so it must
work while the lead is set. Use only read-only navigation for the first pass; do not press
Cancel, Remove or Stop unless you intend to change something.

1. Send `/cc`. Expected: one message titled **Chamber Control**, with a CC summary line and
   exactly these button rows: **Now · Questions**, **Crew · Pulse**, **Lead**, and
   **Refresh · Close**. There must be no Queue, Away, Policy, Ledger or Find button.
2. Press **Now**. Expected: the same message edits to open questions/permissions (or
   “Nothing is waiting for you”), with Back, Refresh and Close.
3. Open an open question. Expected: a page question offers **Answer with text** and
   **Open OpenChamber**; a one-choice form offers option buttons; a form with several fields
   says it must be completed in OpenChamber. Do not answer a real user question just to test.
4. Press **Back**, then **Questions**. Expected: pending questions from the lead with a count,
   or “No pending questions. Questions escalated by the lead session appear here.” Open one;
   expected: the existing item view with the source session and the answer controls: simple
   form options, page questions with **Answer with text**, **Snooze 15m**, Back and Refresh.
   Answer only a harmless test question. Expected after an answer: the list returns with the
   remaining count and “Answer sent.”
5. Send `/questions`. Expected: the Questions screen opens directly (the same pending list or
   empty state), without opening the main menu first.
6. Press **Back**, then **Crew**. Expected: workers with status, load and last report; each
   live worker also has **Open** (opens that chat in OpenChamber), or **Copy id** when no app
   address is known. Open one; expected: Open, Copy id, Pause/Resume, Report, Remove. A
   deleted session has no Open/Copy button. Press **Remove** only to see the confirmation;
   then press **Keep it**. Expected: the worker and its session are unchanged.
7. Press **Back**, then **Lead**. Expected: the selected lead (by default the user's main
   lead), with Suggestions, New since your last message and Now; Needs you when present.
   **Open lead** opens that chat (or **Copy id** without an app address); **Refresh** reloads;
   **Use: …** switches to another lead and back. Suggestions are text, not buttons. Do not
   change real lead data.
8. Press **Back**, then **Pulse**. Expected: open alerts. Open one; expected: Stop, Retry,
   Send, Snooze 15m, Resolve. Press **Stop** only to see the confirmation, then **Keep it**;
   no turn is stopped.
9. Press **Refresh** in a section; expected: the same section reloads. Press **Close**;
   expected: the message becomes “Menu closed”.
10. With a lead set, repeat step 1 and one section. Expected: the menu works and the lead
    binding is unchanged; no session cards appear for menu actions.
11. Inspect `state.json` and the service log. Expected: no CC runtime token; the menu state
    has opaque refs only. An old menu button after 30 minutes answers “expired”.

The legacy **Queue**, **Ledger**, **Find**, **Away** and **Policy** screens and handlers stay
for compatibility, but they are direct-only: there is no main-menu button and no real-token
smoke step uses them.

If Chamber Control is absent or stopped: `/cc` and `/questions` must still open, show that it
is unavailable, and the Questions screen must show an error card with Retry, Back and Close;
other commands must continue to work. No menu action may create or delete sessions.

## 7. Authorization and isolation

1. From a different Telegram account, send `/status` to the bot.
   Expected: no reply (unless that account also has a valid pairing code).
2. From that account, try a forwarded inline button. Expected: “Not allowed”; the session
   does not receive an answer.
3. Inspect the OpenChamber logs. Expected: no bot token and no bearer value.
4. Inspect the panel. Expected: no token value is present in the DOM or network responses,
   only `configured: true` and the bot username.

## 8. Restart and persistence

1. Note the panel “Recent events” and the chat allowlist.
2. Restart the extension (disable/enable) or restart OpenChamber.
3. Expected: the panel returns to the same primary chat and event history; `/status` still
   works.
4. Press a button from a question card that was created before the restart and is still open.
   Expected: the answer reaches the correct session (the ref table and form were persisted).
5. Send a command after restart. Expected: no duplicated old replies; the Telegram offset
   resumed.

## 9. Failure modes

- **No token:** panel shows “needs token” and Settings → Integrations gets a configuration
  note. The service is still healthy (`/health` 200) but does not poll.
- **Bad token:** panel shows “connecting” and the service error; no crash loop.
- **OpenCode grant missing:** `/status` and `/sessions` still list sessions observed in
  events; the panel fact says “event registry only”. Re-approve `opencode` reads for the
  full list.
- **Service not approved:** panel says the local service is not approved; approve it in
  Settings → Extensions.
- **Two pollers:** a second instance with the same token logs a 409 and backs off. Stop one.

## 10. What “pass” looks like

- A form question appears in Telegram and one button press answers the exact session.
- A permission card offers only Allow once / Deny, and the answer reaches OpenChamber.
- `/status`, `/sessions` and `/digest` work from an allowed private chat; the first two
  show Crew and busy/waiting work with the lead as one header line.
- `/cc` opens one message with Now, Questions, Crew, Pulse and Lead plus Refresh/Close; those
  sections are reachable, Back/Refresh/Close edit that message, and the menu works with a lead
  without sending session-event cards. `/questions` opens the Questions screen directly;
  pending questions answer through its item view and the empty state is clear.
- The legacy Queue, Ledger, Find, Away and Policy screens are direct-only and absent from the
  main menu.
- A CC menu action reaches the installed Chamber Control service; destructive actions stop
  at a confirmation screen; an absent/not-ready CC shows an error card and other commands
  keep working.
- No CC token appears in `state.json`, Telegram messages, or logs.
- With a lead, only that session's events arrive; other sessions are ignored silently.
- Deleting or archiving the lead pauses delivery and asks for a new lead; nothing is
  auto-selected.
- A lead that disappeared while the service was down is cleared on startup with one offline
  notice; a lead confirmed archived by OpenCode's archived-session read is cleared with
  archived wording even if the host still resolves it; a valid lead, a host-resolved session
  not confirmed archived, or a probe that cannot read the archive/list/host keeps the binding
  and sends nothing. Restarting a paused state sends no duplicate notice.
- An unauthorized chat is ignored.
- The token appears in neither logs nor the panel.
- After a restart, mappings, offset, the lead binding and an old open card still work.
