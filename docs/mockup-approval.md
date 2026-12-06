# Mockup approval images

Telegram cannot open an OpenChamber question page or a render page. When the lead asks for
mockup approval from Telegram, the question card arrives but the visual does not. Send the
screenshots first through Telegram Desk's media endpoint, then ask the approval question.
The chat sees the images, then the card; the answer goes back to the lead through the normal
question path.

## Lead-only token

The host guest-service proxy carries no caller identity, so `/media` requires a shared
secret the lead is told. It is a barrier, not identity: a same-user worker with shell access
can read the file or setting (see **Security boundary** below). Telegram Desk generates it on
first start at:

- `%USERPROFILE%\.config\openchamber\guest-data\telegram-desk\media-token` (Windows, or
  `%XDG_CONFIG_HOME%\openchamber\...` when that variable is set)
- `~/.config/openchamber/guest-data/telegram-desk/media-token` (Linux/macOS)
- or `<OPENCHAMBER_SERVICE_DATA_DIR>/media-token` when that path is known

The file is created with mode `0600` (on Windows this is advisory; the file inherits the
user-profile ACL), contains 32 random bytes as base64url, and is never logged. If you prefer
a fixed value, save it in **Settings → Integrations → Telegram Desk →
Lead-only media token**. Leading and trailing whitespace is trimmed; a valid setting is
20–200 characters after trimming with no internal whitespace, and it wins over the generated
file. An empty setting means the file. A non-empty invalid setting (too short, too long,
whitespace-only or containing internal whitespace) is ignored with one warning in the service
log; `/status` reports `media.tokenSetting: { present: true, valid: false }`, and the
generated file remains the source.

The lead passes the token in one of two ways:

- through the guest-service proxy, as `query.mediaToken` in the envelope (the proxy cannot
  forward custom headers);
- on a direct service call, as the `X-Telegram-Desk-Media-Token` header (the service bearer
  is still required).

When a fixed integration token is used, give `scripts/send-mockup.mjs` a file containing it
with `--token-file` (or set `TELEGRAM_DESK_MEDIA_TOKEN_FILE`); the generated file no longer
works. Never put the token in the `/media` JSON body, an answer, a chat message or a log. A
caller without the token gets `403 MEDIA_LEAD_ONLY`.

### Security boundary (residual risk)

There is no caller identity to use. The host guest-service proxy carries none, and the
agent-tool endpoint is a fixed OpenChamber action dispatcher that does not proxy to Telegram
Desk. This was checked against the installed endpoint: `projects.list` returns action data
only, and its handler has no route to a guest service and no session-id header. `/media` therefore cannot prove cryptographically that the caller is the lead. The
media token is a shared secret and a barrier, not an identity:

- A worker with shell access under the same OS user can read the fixed setting (if it can
  read OpenChamber's settings) or the generated file, and then send.
- The boundary is worker isolation and policy: keep the token out of worker prompts and
  approval work on the lead. A fixed setting only relocates the secret to OpenChamber's
  `guest-auth.json`, which is also plain text and readable by the same user; it is not a hard
  boundary.
- For a hard boundary, isolate workers at the OS/account level; this token cannot replace
  that.
- Within this limitation the token is still useful: it is never logged, never in the
  `/media` JSON body, never returned in a response, and ordinary workers that only have the
  guest proxy cannot send without it.

Replace the setting, or delete the file and restart the service, to rotate the token.

### Accepted residuals

- `/media` deliberately accepts broad mockup folders: raw `<OS temp>`, `<OS temp>/opencode`,
  all of `Documents`, and the lead session's directory. A same-user process can put a file
  there; this is a convenience trade-off, not a boundary.
- The lead directory comes from the persisted session registry/state, never from a request
  field. If the lead moves or is rebound, the new registry directory is used on the next call.
- Token file mode `0600` is a POSIX permission; Windows uses the inherited profile ACL.
- `TELEGRAM_DESK_ALLOW_INSECURE=1` bypasses the service bearer on loopback as an existing
  development escape hatch. `/media` still needs its media token, but do not use that mode on
  a shared machine.
- The `send-mockup.mjs` e2e test uses a copied `serviceRequestBodySchema` in
  `tests/smoke.test.js`, not the host's live schema. If OpenChamber changes that schema, the
  copy and the test must be updated; the live host route remains authoritative.
- `media-out` has its own `isInside`, aligned with the reply-media checker: it accepts a
  child named like `..proof`, resolves symlinks/junctions before containment, and `/media`
  tests cover a `..proof.png` file and a Windows junction lead directory.
- `allowedImageRoots` (reply embeds) checks for a filesystem root before realpath, so a
  junction to a filesystem root can still be added as a reply-image root. `/media` uses
  `allowedMediaRoots`, which filters after realpath; the reply-embed junction edge remains an
  accepted residual.

## Endpoint

`POST /media` on the Telegram Desk service. It targets the primary Telegram chat; when a
lead is bound, every sent message id is recorded with the lead session, so replying to a
photo still reaches the lead.

```json
{
  "images": ["C:\\work\\app\\artifacts\\mockup-login.png"],
  "caption": "Login screen, desktop and mobile",
  "text": "Please approve the layout."
}
```

| Field | Required | Meaning |
|---|---|---|
| `images` | no, unless `text` is absent | 1–10 absolute local paths. All must be valid or nothing is sent. |
| `caption` | no | Up to 1,024 characters, attached to the first image. Plain text, HTML-escaped. |
| `text` | no | Up to 4,096 characters, sent as one separate message after the images. Plain text. |

The request is all-or-nothing before the first Telegram call: one missing, unreadable,
oversized or out-of-root file returns an error and sends nothing. Validation of all paths
runs before any upload. The accepted bytes are snapshotted, then size/mtime/ctime/inode and
a SHA-256 of the file are re-checked immediately before sending; a file that changes is
`409 MEDIA_FILE_CHANGED` and nothing is sent.

### Limits and file handling

| Item | Rule |
|---|---|
| Images per request | 1–10; use several requests for a larger set |
| Photo | JPEG/PNG up to 10 MB: `sendPhoto` (one) or `sendMediaGroup` (2–10) |
| Document | Anything else, or a JPEG/PNG over 10 MB, up to 50 MB: `sendDocument`, or a document item in the group |
| Total upload | 100 MB per request |
| Caption | 1,024 characters; Telegram's caption limit |
| Text | 4,096 characters; Telegram's message limit |
| Source | Absolute local path. No URLs, relative paths or remote files. |
| Allowed folders | `<OS temp>`, `<OS temp>/opencode`, `<home>/Documents`, the lead session's directory |
| Symlinks | Resolved first; the real file must still be inside an allowed folder, and a junction root compares by its target |

Larger images are documents on purpose: Telegram's photo upload is limited to 10 MB and
JPEG/PNG, while a document keeps the full file and its name.

## How the lead calls it

The service is loopback-only and requires its own bearer. An agent session should not need
that bearer: call the service through OpenChamber's local guest-service proxy, which adds
the bearer itself. Agent shells normally have `OPENCHAMBER_AGENT_TOOL_URL`; its origin is
the local app.

The TD checkout ships `scripts/send-mockup.mjs`, which reads the lead-only token file,
builds the proxy envelope and checks the result. Run it from that checkout; it never prints
the token.

```js
// send-mockup.mjs — run with: node send-mockup.mjs C:\...\one.png C:\...\two.png
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const app = new URL(process.env.OPENCHAMBER_AGENT_TOOL_URL).origin;
const tokenPath = process.env.TELEGRAM_DESK_MEDIA_TOKEN_FILE
  || join(homedir(), '.config', 'openchamber', 'guest-data', 'telegram-desk', 'media-token');
const mediaToken = (await readFile(tokenPath, 'utf8')).trim();
const images = process.argv.slice(2);
const envelopeBody = {
  method: 'POST',
  path: '/media',
  query: { mediaToken },
  body: JSON.stringify({ images, caption: 'Mockup for approval' }),
};
const response = await fetch(`${app}/api/guests/telegram-desk/service/request`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(envelopeBody),
});
const envelope = await response.json();
const result = JSON.parse(envelope.body ?? '{}');
if (envelope.status !== 200 || !result.ok) {
  console.error(result);
  process.exit(1);
}
console.log(`Sent ${result.images.length} image(s) to chat ${result.chatId}`);
```

The token is in the proxy envelope's `query`, not in the `/media` JSON body. Do not print
`mediaToken` or add it to a command line that is logged.

The proxy envelope has `body` as a JSON **string**, not an object. Without
`OPENCHAMBER_AGENT_TOOL_URL`, derive the app origin from OpenChamber's `desktopLocalPort`
in `settings.json`, or use the app URL you already have. On a server with an OpenChamber UI
password, make the proxy call as an authenticated app client; the host still adds the
Telegram Desk service bearer, so the agent still never handles either token.

A direct call is possible only inside the service's own environment, because it needs the
service port and token; do not invent them:

```bash
curl -X POST "http://127.0.0.1:$OPENCHAMBER_SERVICE_PORT/media" \
  -H "Authorization: Bearer $OPENCHAMBER_SERVICE_TOKEN" \
  -H "X-Telegram-Desk-Media-Token: $TELEGRAM_DESK_MEDIA_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"images":["C:\\work\\app\\artifacts\\mockup.png"],"caption":"Mockup"}'
```

The bot token is read from **Settings → Integrations → Telegram Desk → Bot token** by the
service. Neither the bot token nor the media token is accepted in a `/media` JSON body,
returned by this endpoint or written to logs.

## Approval workflow

1. **Capture the visual.** Use OpenChamber's `openchamber_web` → `browser.capture` (it
   returns a path inside the project), your own screenshot tool, or an existing mockup file.
   Make sure the path is absolute and inside one of the allowed folders. A project worktree
   is normally the lead session's directory.
2. **Send the images before the question.** Read the lead-only token from the TD data dir
   first; do not print it. The helper below reads it automatically.
   ```bash
   node scripts/send-mockup.mjs --caption "Login screen" --text "Please approve" C:\work\app\artifacts\mockup-login.png
   ```
   Use `caption` for what the images show and `text` for a short instruction. Do not include
   the approval choice in `text`; the question card carries the buttons.
3. **Check the answer.** Only ask for approval when `ok` is `true`. If the response is
   `ok: false`, fix the path or size and retry; do not post an approval card whose images the
   user cannot see.
4. **Ask the approval question.** Use the normal question tool with one clear choice field
   (for example `Approve` / `Request changes`), and make the card text stand on its own:
   “The mockup is in the images above…”. The render page will not be delivered; the images
   and this card are the whole approval surface.
5. **Partial failure.** If the images were sent and only `text` failed, the response is
   `502` with `partial: true`, the `images[].messageId` values and a `sent` object. The
   visuals are already in the chat; either resend `text` or put the instruction in the
   question card. Do not resend the same images unless the user asks, because a retry
   duplicates them. A text-only request that fails has `partial: false`, no `sent` and
   `The text message failed…`; nothing was posted.

## Responses

Success:

```json
{
  "ok": true,
  "chatId": 123456789,
  "images": [
    {
      "path": "C:\\work\\app\\artifacts\\mockup-login.png",
      "name": "mockup-login.png",
      "kind": "photo",
      "bytes": 184320,
      "messageId": 501
    }
  ],
  "textMessageId": 502,
  "bytes": 184320
}
```

| Status | Code | Meaning |
|---|---|---|
| 200 | — | Images (and optional text) were sent |
| 400 | `MEDIA_NOT_FOUND`, `MEDIA_OUTSIDE_ROOTS`, `MEDIA_BAD_PATH`, `MEDIA_TOO_MANY`, … | Bad request or invalid file; nothing was sent |
| 401 | — | Missing or wrong service bearer (direct calls) |
| 403 | `MEDIA_LEAD_ONLY` | Missing or wrong lead-only media token; nothing was sent |
| 409 | `MEDIA_NO_CHAT` | No primary Telegram chat is paired |
| 409 | `MEDIA_FILE_CHANGED` | An image changed after validation; nothing was sent |
| 413 | `MEDIA_TOO_LARGE`, `MEDIA_TOTAL_TOO_LARGE` | A file is over 50 MB or the request totals over 100 MB |
| 502 | `MEDIA_TELEGRAM_FAILED` | Telegram refused the upload; `telegram.code`, `telegram.status` and `telegram.retryAfter` are included when known |
| 502 | `MEDIA_TEXT_FAILED` | The separate text message failed; `partial: true` only when images were already sent |
| 503 | `NO_TOKEN` | No bot token in the integration settings |
| 503 | `MEDIA_UNAVAILABLE` | This build cannot send media |

A file error lists every failed path:

```json
{
  "ok": false,
  "code": "MEDIA_NOT_FOUND",
  "error": "Image not sent: File not found.",
  "images": [
    { "path": "C:\\work\\app\\artifacts\\missing.png", "code": "MEDIA_NOT_FOUND", "error": "File not found." }
  ]
}
```

A partial send (images first, text failed):

```json
{
  "ok": false,
  "code": "MEDIA_TEXT_FAILED",
  "error": "The images were sent, but the text message failed: network error",
  "images": [ { "path": "C:\\...\\mockup.png", "name": "mockup.png", "kind": "photo", "bytes": 184320, "messageId": 501 } ],
  "sent": { "images": [ { "path": "C:\\...\\mockup.png", "name": "mockup.png", "kind": "photo", "bytes": 184320, "messageId": 501 } ], "textMessageId": null },
  "partial": true
}
```

A text-only request that failed (nothing was sent):

```json
{
  "ok": false,
  "code": "MEDIA_TEXT_FAILED",
  "error": "The text message failed: network error",
  "partial": false
}
```
