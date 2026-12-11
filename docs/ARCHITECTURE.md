# Architecture

Living document — update as stages land. See `SPEC.md` for the authoritative
product/behavior spec; this file tracks the *as-built* system.

## Topology

```
   Browser
     │  https
     ▼
 ┌───────────────────────────┐        ┌──────────────────────────────┐
 │  Frontend (Angular)       │  wss   │  Backend (Spring Boot, Java)  │
 │  static build             │───────▶│  long-running process         │
 │  Cloudflare Workers       │        │  Fly.io (always-on machine)   │
 │  quickdot.amartian.ca     │        │  api.quickdot.amartian.ca     │
 └───────────────────────────┘        └──────────────────────────────┘
```

- No database, no Redis, no object storage. All room state and in-flight
  content live in backend process memory only, per spec §2.
- Single Fly.io machine (v1 explicitly forgoes horizontal scaling).

## Repository layout

```
quickdot/
  backend/        Spring Boot app (modular monolith, packages by feature)
    room/         room registry, lifecycle, TTL              [Stage 1]
    ws/           websocket handler, session tracking, protocol,
                  origin lock                                [Stage 2/6]
    relay/        text + file relay, chunking, rate limits,
                  size/type/MIME enforcement                 [Stage 3-4]
    audit/        metadata-only logging (IP hashing, file digest) [Stage 6]
    web/          health check, config, CORS, security headers [Stage 0/6]
  frontend/       Angular app (standalone components)
  docs/
    ARCHITECTURE.md   this file
    DECISIONS.md      ADR log
    KNOWLEDGE.md      ledger — Jeremy triages manually
    IDEAS.md          deferred / v2 ideas
    DEPLOY.md         deploy runbook (manual steps requiring account access)
  CLAUDE.md           agent working rules
  legal/
    PRIVACY-POLICY.md
    TERMS-OF-SERVICE.md
  ACCESSIBILITY.md
  .github/workflows/  CI (build+test) and deploy (gated, opt-in)
```

## Backend

- Java 21, Spring Boot 4.1 (see ADR-0001), Maven (wrapper committed, no local
  Maven install required).
- `GET /healthz` (`web` package) — plain 200 JSON, independent of Actuator, so
  it stays stable regardless of what Actuator exposes. Actuator's own
  `/actuator/health` is also present (management endpoint exposure limited to
  `health` only) but is not the contract the spec/Fly health checks use.
- `server.port` reads `${PORT:8080}` so it works both locally and on Fly
  (which injects `PORT`).

### Room domain [Stage 1]

- `room.Room` — code, `createdAt`, `expiresAt` (fixed at construction — never
  extended by later joins, per spec §4), a `ConcurrentHashMap` of
  participants, and an `itemCount` counter for the per-room item cap
  (enforced starting Stage 4).
- `room.Participant` — currently just `id` + `ip`. `name` and the WebSocket
  session attach in Stage 2 once there's a transport to hang them off; adding
  those fields now would be speculative.
- `room.RoomCodeGenerator` — 6-char codes from the no-ambiguous-chars alphabet
  (`ABCDEFGHJKMNPQRSTUVWXYZ23456789`), matching both the spec and the
  prototype's `genCode()`.
- `room.RoomRegistry` (`@Service`) — the single `ConcurrentHashMap<code, Room>`
  registry. `createRoom`/`findActiveRoom`/`join`/`leave`, plus a
  `@Scheduled` `sweep()` (default every 10s) that evicts expired rooms and
  rooms empty past the 30s grace window. Takes a `Clock` bean
  (`web.AppConfig`) rather than `Instant.now()` directly, so tests can drive
  time deterministically instead of sleeping.
- Room creation/participant IP-based rate limiting (spec §6: ≤20 rooms/IP/hr,
  ≤5 concurrent rooms/IP) is deliberately **not** implemented yet — it's
  Stage 6 (Hardening) scope, since it needs the IP-tracking layer that stage
  introduces. `Participant.ip` is captured now so that layer has something to
  key off later.
- `room.RoomController` — `POST /api/rooms` → `{code, expiresAt}`. Not in the
  spec's own protocol description but required for the app to function at
  all (see ADR-0007); this is also where the Stage 6 per-IP creation limit
  will attach.

### WebSocket presence [Stage 2]

- `ws.QuickDotWebSocketHandler` (`extends TextWebSocketHandler`) — one
  connection per participant at `/ws/{roomCode}`. On connect: looks up the
  room, joins it via `RoomRegistry`, sends `welcome` (self + current
  participants + the room's `expiresAt`), then broadcasts `joined` to
  everyone else. On disconnect: leaves the room and broadcasts `left`.
  Rejects with an `error` message (`ROOM_NOT_FOUND` / `ROOM_FULL`) and closes
  if the room doesn't exist or is full. Binary frames aren't handled yet —
  that's Stage 4, at which point this handler will need to stop extending
  `TextWebSocketHandler`.
- `ws.RoomCodeHandshakeInterceptor` — pulls the room code out of the request
  path into a session attribute before handshake, since Spring's WebSocket
  registry doesn't do MVC-style `@PathVariable` extraction.
- `ws.SessionRegistry` — live `WebSocketSession` by participant id, plus
  last-pong timestamps. Deliberately separate from `RoomRegistry` — the room
  domain stays transport-agnostic; this is the only place that knows about
  `WebSocketSession`.
- **End room (ADR-0022):** `end-room` with the room's `hostToken` (from
  `POST /api/rooms`, never broadcast) makes the handler send `room-ended`
  `{by}` to the others, close every session and `RoomRegistry.end` the
  room. A wrong token gets `error` `NOT_HOST`.
- `ws.FunNameGenerator` — adjective+creature names, word lists copied
  verbatim from the prototype's `ADJ`/`CREA` arrays (spec §5).
- `ws.KeepAliveScheduler` — `@Scheduled` ping every `ws.ping-interval-seconds`
  (default 20s); drops any session that hasn't ponged within 2 intervals.
  Dropping just calls `session.close()` — cleanup and the `left` broadcast
  happen through the handler's normal `afterConnectionClosed`, so there's one
  disconnect code path, not two.
- `ws.WebSocketConfig` — registers the handler at `/ws/*` with
  `setAllowedOriginPatterns("*")`. **Temporary**: spec §6 requires locking
  this to the exact production origin; it's permissive now only because local
  dev and the Cloudflare Tunnel put the Angular dev server on a different
  origin than the backend. Must be tightened in Stage 6 — tracked via a
  `TODO(Stage 6)` comment at the call site, not yet in `KNOWLEDGE.md` since
  it's already spec'd as Stage 6 scope.
- **Jackson 3, not 2** (see ADR-0006): Spring Boot 4.1 ships
  `tools.jackson.databind`, not `com.fasterxml.jackson.databind`. Every
  JSON-touching class in this repo imports from `tools.jackson.*`.

### Text relay [Stage 3]

- `relay.TextRateLimiter` — sliding-window per-participant limit (default 30
  messages / 10s, spec §6). Lives in `relay`, not `ws`, since chunked file
  relay (Stage 4) will need its own rate limiting alongside it.
- The handler's `"text"` case in `handleTextMessage`: checks the rate limiter,
  then `Room.tryIncrementItemCount(maxItems)` (the per-room 200-item cap,
  spec §6 — enforced now because it's a direct use of the counter Stage 1
  already built, not new infrastructure), then relays
  `ws.protocol.OutgoingTextMessage` to every *other* participant. The sender
  is not echoed back — matches the prototype, which relies on the sender's
  own optimistic local UI update rather than a server round-trip.

### File relay + safety [Stage 4]

- `ws.QuickDotWebSocketHandler` now extends `AbstractWebSocketHandler`
  directly (not `TextWebSocketHandler`) and overrides both
  `handleTextMessage` (for `file-start`/`file-end`, JSON) and
  `handleBinaryMessage` (for `file-chunk`).
- `relay.ChunkFrame` — the binary wire format for a chunk: 4-byte transferId
  length + transferId UTF-8 + 8-byte sequence (long) + payload. Encode/decode
  are symmetric; used identically for client→server and the relayed
  server→client copy.
- `relay.FileTransfer` / `relay.FileTransferRegistry` — in-memory per-upload
  state (sender, declared size, bytes received so far, last sequence, "have
  I sniffed the first chunk yet"). Never buffers file bytes itself — only
  counters. `hasActiveUpload(participantId)` enforces the 1-concurrent-upload
  per connection limit (spec §6).
- `relay.BlockedExtensions` — the spec §6 extension blocklist, checked at
  `file-start` before any bytes are accepted.
- `relay.MimeSniffer` — wraps `org.apache.tika.Tika` (tika-core only, no
  parsers) for magic-byte detection. Runs once, on the first chunk of a
  transfer (the earliest point actual bytes exist — `file-start` carries
  none), against a curated dangerous-type set rather than a full
  extension↔MIME matrix (see ADR-0008). This is the one place a chunk is
  briefly inspected in memory; it's never retained or written to disk, and
  the "never buffer the whole file" rule still holds since only that single
  ≤256 KB chunk is touched.
- `relay.UploadRateLimiter` — sliding window scoped **per room** (spec §6:
  ≤30 uploads/room/minute, ADR-0030), unlike `TextRateLimiter` which is per
  connection. `Room.tryReserveBytes` adds a total-bytes budget per room
  (`relay.room.max-bytes`, 1 GiB).
- Flow: `file-start` validates (size, extension, concurrent-upload,
  room upload-rate, room item-cap) and either relays the start to other
  participants or sends an `error` to the sender and creates no transfer
  state. `file-chunk` re-validates cumulative size against both the declared
  size and the hard 100 MB cap, sniffs only the first chunk, and relays
  straight through — no reassembly, no disk. `file-end` relays and frees the
  upload slot. Any rejection mid-transfer removes the transfer server-side,
  errors the sender with the `transferId`, and sends peers `file-aborted` so
  they drop the partial file (ADR-0029; the same happens if the sender
  disconnects mid-file). A valid `file-start` is answered with
  `file-accepted` to the uploader, who must not send chunks before it
  (ADR-0030).
- **Outbound writes are serialized (ADR-0029).** On join, each session is
  wrapped in `ConcurrentWebSocketSessionDecorator` (15 s send-time limit,
  8 MB buffer limit); that wrapper is what `SessionRegistry` holds and what
  `QuickDotWebSocketHandler.outbound()` resolves for the raw session Spring
  passes to callbacks. The keep-alive ping, text relay and chunk relay can
  therefore never write to one socket at the same time. Before forwarding a
  chunk the handler waits (`awaitCapacity`, ≤10 s) while a receiver's queue
  is over the 2 MB soft limit, which stalls the sender's read loop so TCP
  and the browser's `bufferedAmount` push back — end-to-end flow control
  with no extra protocol messages.
- `ws.WebSocketConfig` now also declares a `ServletServerContainerFactoryBean`
  sizing the container's max binary/text message buffers to fit one 256 KB
  chunk plus framing overhead (spec §5). This bean needs a real JSR-356
  container, which is why `QuickdotApplicationTests` runs with
  `webEnvironment = RANDOM_PORT` instead of the default mock environment
  (ADR-0009).

### Hardening [Stage 6]

- **Origin lock**: `ws.WebSocketConfig.setAllowedOrigins(...)` and
  `web.AppConfig.addCorsMappings` both read one `app.allowed-origin`
  property (ADR-0012) instead of the Stage 2/5 `*`/permissive stopgap.
  Defaults to the Angular dev origin locally; `APP_ALLOWED_ORIGIN` overrides
  it everywhere else (`docs/DEPLOY.md`). Verified end-to-end (not just unit
  tests against the handler) in `ws.OriginCheckIntegrationTest`, since the
  check runs in Spring's handshake interceptor before the handler runs.
- **Security headers**: `web.SecurityHeadersFilter`, a plain
  `jakarta.servlet.Filter` `@Component`, sets `Content-Security-Policy`
  (`default-src 'none'`, since this backend never serves HTML — only JSON
  and WebSocket upgrades), `Strict-Transport-Security`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
  `X-Frame-Options: DENY`, and a minimal `Permissions-Policy` on every
  response (spec §6).
- **Metadata audit log** (`audit` package, ADR-0013): `audit.AuditLog` logs
  `room_created`, `participant_joined`, and `file_relayed` events (timestamp,
  room code, hashed IP, and for files, a SHA-256 + size + MIME type) through
  a dedicated `ca.amartian.quickdot.audit` SLF4J logger. `audit.IpHasher`
  salts and truncates IPs (`app.ip-hash-salt` / `APP_IP_HASH_SALT`) so the
  raw address is never written to disk. `logback-spring.xml` routes that
  logger to its own rolling file (`logs/audit.log`, daily rotation,
  30-day `maxHistory`, matching spec §6's stated retention) separate from
  general application logs. `relay.FileTransfer` carries a running
  `MessageDigest` (updated per chunk, finalized once at `file-end`) so the
  file hash never requires buffering the file itself.
- **Error monitoring (Sentry, ADR-0017)**: backend uses
  `sentry-spring-boot-4-starter` + `sentry-logback` (ERROR logs → events,
  WARN → breadcrumbs; the audit logger never reaches Sentry because of
  `additivity="false"`). `monitoring.SentryScrubber` is the before-send and
  before-breadcrumb hook: drops request/user/server name, replaces every
  exception message with `[redacted]`, and rewrites room-code paths
  (`/ws/`, `/r/`, `/api/rooms/`) to `:code`. Frontend mirrors this in
  `core/sentry.ts` (`@sentry/angular`, Angular `ErrorHandler`), with console,
  DOM-click and session integrations removed. Both sides are disabled when
  the DSN is empty (`SENTRY_DSN` Fly secret / `environment.sentryDsn`).
- **Load/hostile-input test**: `tools/loadtest/loadtest.py` attacks each
  §6 limit from a real client and streams full-size files through N rooms
  while sampling `/healthz`. Prod run 2026-09-28: all 10 §6 checks pass;
  3 × 25 MB concurrent transfers at 5.1-5.9 MB/s each, `/healthz` median
  83 ms / max 553 ms, no OOM on the 512 MB machine. Uses certifi's CA
  bundle when installed (this dev machine's Windows store fails LE chains).
- **Client IP + per-IP room limits (ADR-0018)**: `web.ClientIpResolver`
  returns Fly's `Fly-Client-IP` header when `app.trust-fly-client-ip` is on
  (only in fly.toml), else the socket peer. Used by `RoomController` and,
  via `RoomCodeHandshakeInterceptor`'s `clientIp` session attribute, by the
  WebSocket handler, so audit hashes and limits see the real user.
  `room.RoomCreationLimiter` wraps room creation: ≤5 unexpired rooms per
  hashed IP (`Room.creatorKey`) and ≤20 creations per sliding hour, HTTP
  429 `{code: "ROOM_LIMIT", message}` otherwise. Idle keys are evicted every
  10 min. The landing page shows the server's message on a 429.

## Frontend

- Angular (standalone components, no NgModules), SCSS, `ssr=false` (static
  build only — this is a Cloudflare Workers static-assets deploy, no Angular
  Universal/SSR server). No `zone.js` — the app is zoneless, so all reactive
  state is Angular signals (WebSocket callbacks and the TTL interval write to
  signals directly; there's no zone patching to fall back on).
- Build output: `frontend/dist/frontend/browser` — served by Cloudflare
  Workers static assets per `frontend/wrangler.jsonc`, with SPA fallback so
  `/r/:code` deep links return `index.html` (ADR-0016).

### Room UI [Stage 5]

- `core/room.service.ts` (`providedIn: 'root'`) — owns the single active
  room's `WebSocket` and all its state as signals (`you`, `participants`,
  `items`, `expiresAt`, `connectionState`, `fatalError`, `uploading`). One
  room is active app-wide at a time, matching the backend's
  one-connection-per-participant model; `connect(code)` resets prior state.
  Mirrors `ws.protocol.*` message shapes exactly (`core/protocol.ts`) and the
  binary chunk framing (`core/chunk-frame.ts` mirrors
  `relay.ChunkFrame`) byte-for-byte.
- `core/room-api.service.ts` — `POST /api/rooms` via `HttpClient`.
- Routing carries the room code (`/r/:code`), not a URL hash like the
  prototype — this gets "auto-rejoin on refresh" for free (reloading a
  `/r/:code` tab just reconnects, as a new participant; there's no session
  token in spec §5 to resume an old one, which matches "no accounts, no
  identity").
- File send (ADR-0030): each file is added to the feed as "queued" and sent
  from a one-at-a-time queue. `file-start` is sent and the client waits for
  `file-accepted` (10 s timeout) before streaming 256 KB `ChunkFrame` slices,
  pausing while `socket.bufferedAmount` > 4 MB, then `file-end`. A
  `RATE_LIMITED` refusal is retried every 4 s (up to 20 times); any other
  refusal or abort fails just that file, shown on its own row. File receive:
  the item appears at `file-start` with a progress bar; chunks are buffered by
  `transferId` in memory only until `file-end`, then assembled into one
  `Blob`. `file-aborted` removes the partial item. Malformed frames are
  dropped (`ChunkFrameError`) rather than thrown out of `onmessage`.
- Per-message ⋯ menu (copy/download/report; Report drafts a metadata-only
  `mailto:` to the abuse inbox via `core/report.ts`, ADR-0021) is positioned with CSS
  (`position:absolute` within the message bubble) rather than the
  prototype's JS bounding-rect calculation — same behavior, no
  `ElementRef`/measurement code needed.
- Client-side file-size/extension checks (`core/limits.ts`) mirror the
  server's spec §6 limits for immediate UX feedback; the server re-checks
  everything regardless (the client is never trusted).
- Global design tokens (the prototype's `:root` CSS variables, Google Fonts)
  live in `src/styles.scss` / `src/index.html`; per-page styles are ported
  into each component's `.scss` faithfully from `quickdot.html`.

### v2 redesign [post-launch, ADR-0022]

- **Theme:** `core/preferences.service.ts` holds theme (auto/light/dark)
  and layout (bubbles/ledger) in localStorage and sets `data-theme` on
  `<html>`; an inline script in `src/index.html` does the same before first
  paint. Dark tokens live under `:root[data-theme="dark"]` in `styles.scss`.
- **Toasts (ADR-0027):** `ToastService` keeps up to 3 messages, each on its
  own timer (length-scaled, capped at 8 s). They stack in a fixed `.toaster`
  region in the bottom-left corner (raised above the composer in a room).
- **Landing spacing (ADR-0027):** vertical gaps are multiples of `--u`, an
  8px unit that eases on short windows; the headline scales with `vh` too.
- **Landing theme toggle (ADR-0026):** a sun/moon button top right calls
  `PreferencesService.toggleTheme()`, which flips the resolved theme (`dark`
  signal) and saves it as an explicit light/dark preference.
- **Old browsers (ADR-0024):** the same inline script checks for
  `Object.hasOwn`, `Array.prototype.at` and `crypto.randomUUID` (Chrome 93+,
  Safari 15.4+, Firefox 95+). Without them it sets `data-unsupported` on
  `<html>`, which reveals a static "Your browser is out of date" note inside
  `<app-root>`; `main.ts` then skips `initSentry()` and bootstrap.
- **Participant colours:** `RoomService.slots` gives each other participant
  the lowest free slot (0-6, `--p0`..`--p6`) as they appear, per viewer, for
  the life of the room. Items carry `senderId` and `at` for the coloured
  name and the relative time.
- **Room header:** centred invite while waiting; once anyone joins it
  collapses to one row (`.compact`) with a code chip, countdown, the room ⋯
  menu and a two-tap leave X. Under 440px the chip and countdown give way to
  a mini countdown next to your name (the name truncates first, so the
  countdown always shows); under 960px the brandmark is hidden in a room,
  and the footer is hidden in a room at every width (`App` host class
  `in-room`). Under 500px tall (landscape phones) the waiting invite drops
  the link graphic and the empty-feed hint so the composer stays on screen.
- **Message ⋯ menu** opens upwards (`.menu.up`) when there's less than
  140px of feed below its trigger, so Report is never clipped by the feed.
- **Room menu:** copy/share link (system share sheet on touch), copy code,
  layout and theme (`menuitemradio`), leave, and for the creator "End room
  for everyone" (two taps). Uses the same ARIA menu keyboard handling as the
  item menu.
- **End for everyone:** `core/host-token.ts` keeps the `hostToken` from
  `POST /api/rooms` in sessionStorage; `RoomService.endRoom` sends
  `end-room`; peers receive `room-ended` and `endedBy` routes them home.
- **Files:** drag-and-drop anywhere (`.dropveil`), paste anywhere (files
  send, text goes to the composer), multi-select; all go through
  `RoomService`'s one-at-a-time upload queue.
- **Full room:** `ROOM_FULL` shows a dismissable `alertdialog` notice
  (`core/notice.service.ts`, rendered in `app.html`) instead of a toast.

### Reconnect UI [Stage 6]

- `core/room.service.ts` tracks `intentionalClose` and a reconnect-attempt
  counter (ADR-0014). An unrequested socket close/error — not `leave()`, not
  a fatal `ROOM_NOT_FOUND`/`ROOM_FULL` rejection — sets `connectionState` to
  `'reconnecting'` and retries the same room code with capped exponential
  backoff (1s/2s/4s/8s, then holding at 8s), without clearing `items` or
  `participants` the way a fresh `connect()` does.
- `room/room.html` shows a blinking "Reconnecting…" label in place of the
  presence line while `connectionState() === 'reconnecting'`, and disables
  the composer's Send/Attach buttons whenever `connectionState() !== 'open'`
  so a message typed mid-reconnect isn't silently swallowed.
- No separate "give up" state: retries continue until either the connection
  recovers or the room's TTL elapses (the Stage 5 TTL-expiry effect already
  navigates away at that point).

## Deploy

- Backend: Docker multi-stage build (`backend/Dockerfile`) → Fly.io
  (`backend/fly.toml`), always-on single machine, Toronto region (ADR-0003).
- Backend live at `api.quickdot.amartian.ca` (DNS-only CNAME →
  `quickdot-api.fly.dev`, Fly-issued cert); one machine, cost-locked per
  ADR-0015.
- Frontend: Cloudflare Workers static assets (not Pages — ADR-0016),
  Git-connected Worker `quickdot` (root `frontend/`, build `npm run build`,
  deploy `npx wrangler deploy`), live at `quickdot.amartian.ca` and
  `quickdot.jeremy25anya.workers.dev`.
- See `docs/DEPLOY.md` for the exact one-time setup steps (account-linked,
  must be run by the account owner).

## Delivery receipts (ADR-0032)

`Room` keeps, per transfer id, who sent it and who still owes a receipt.
`FileTransfer` holds the recipient set fixed at `file-start`; only they get its
messages and bytes, so someone joining mid-upload gets nothing for that file.
The client's rules for the status line live in `core/delivery.ts`.

## Device copy (ADR-0033)

`core/room-cache.ts` stores item metadata and blobs in IndexedDB, keyed by tab
id (sessionStorage) and item id. `RoomService` saves as items settle, restores
on the first `welcome`, and clears on `leave()`. The client closes with code
1000 and reason `leave` when leaving on purpose; any other close holds the room.

## Select mode (ADR-0034)

Client only. `core/selection.ts` holds the rules (what can be picked, what a
step or a drag does), `core/zip.ts` writes the zip, and `room/room.ts` +
`room/select.scss` handle the gestures and the bars that replace the header and
composer while selecting. Files come from the blob URLs the feed already holds.
