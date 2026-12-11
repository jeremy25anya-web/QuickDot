# Decisions (ADR log)

Append an entry per non-trivial decision. Newest at the bottom.

---

## ADR-0001: Spring Boot 4.x instead of 3.x

**Date:** 2026-08-15
**Stage:** 0

**Context:** SPEC.md pins Spring Boot 3.x, reasoning that it "matches
job-search target." As of this build, Spring Boot 3.x is no longer offered by
start.spring.io (metadata reports a minimum compatible version of 4.0.0) and
is EOL upstream.

**Decision:** Build on Spring Boot 4.1.0 (current stable) instead. The spec's
own stated reason for pinning a version — matching what's current/marketable
— argues *for* moving off an EOL line, not for staying on it.

**Consequences:** Dependency artifact IDs differ slightly from 3.x (e.g. the
web starter is `spring-boot-starter-webmvc`, not `spring-boot-starter-web`).
Java 21 baseline is unaffected. No other spec requirement depends on the 3.x
line specifically.

---

## ADR-0002: Backend deploy target scaffolded, not executed

**Date:** 2026-08-15
**Stage:** 0

**Context:** Stage 0's acceptance criteria requires both subdomains to serve
live HTTPS traffic in prod. Doing that requires Fly.io and Cloudflare account
logins (interactive OAuth), which the agent cannot perform. The user chose to
handle the actual authenticated deploy steps themselves rather than share
credentials.

**Decision:** Ship a complete, ready-to-run deploy scaffold (`backend/Dockerfile`,
`backend/fly.toml`, CI workflows) and a step-by-step runbook
(`docs/DEPLOY.md`) instead of attempting the deploy directly. Stage 0 is not
marked done until the user confirms both subdomains are live and `/healthz`
returns 200 in prod, per the spec's own "done when" criteria.

**Consequences:** Stage 0 has two parts: agent-completed scaffolding (done)
and user-executed deploy + DNS (pending, tracked in KNOWLEDGE.md). The
`deploy-backend.yml` CI workflow is wired but gated behind a `FLY_DEPLOY_ENABLED`
repo variable so it no-ops until the user opts in, rather than failing on every
push to main.

---

## ADR-0003: Fly.io region — Toronto (yyz), always-on single machine

**Date:** 2026-08-15
**Stage:** 0

**Context:** Spec requires an always-on machine (no scale-to-zero cold start)
and calls out Fly.io as the primary target, Ontario as the operator's
jurisdiction.

**Decision:** `primary_region = "yyz"` (Toronto), `min_machines_running = 1`,
`auto_stop_machines = false`, `shared-cpu-1x` / 512MB. This is the smallest
config that satisfies "always-on" and keeps data closest to the operator's
jurisdiction (relevant given the room state and IP-based rate limiting all
live in that single instance's memory).

**Consequences:** Single point of failure by design (v1 explicitly forgoes
horizontal scaling / Redis — see spec §10). Region and size are easy to change
later in `fly.toml` if load-testing (Stage 6) says otherwise.

---

## ADR-0004: Temporary local-dev + Cloudflare Tunnel hosting during funding gap

**Date:** 2026-08-17
**Stage:** 0

**Context:** `flyctl launch` failed with "requested machine count exceeds
organization limit" — the Fly org has no payment method on file, and Fly
requires one before it will place machines even within free-tier allowances.
Resolving this is expected to take ~1-2 weeks. Blocking all of Stages 1-5 on
that timeline isn't worth it when local development can proceed in the
meantime, and cross-device testing (e.g. checking the UI on a phone, sharing
a room with someone else for a real WebSocket test) still needs *some*
publicly reachable hostname in the interim.

**Decision:** Continue backend + frontend development locally
(`mvn spring-boot:run` / `ng serve`), and use a Cloudflare Tunnel — a named
tunnel routed to `api.quickdot.amartian.ca`, the same hostname planned for
Fly production — for any cross-device or shared testing needed before the
Fly deploy is unblocked. Fly.io remains the production target; this is a
timing workaround, not a target change, and `SPEC.md` is unchanged.

**Consequences:** No code change needed to move between localhost, the
tunnel, and eventual Fly production — the frontend's API/WS base URL is an
environment config (`frontend/src/environments/`), and the tunnel targets
the exact hostname Fly will eventually serve. Cloudflare Tunnel requires no
credit card, supports WebSockets by default, and reuses the `amartian.ca`
zone already on Cloudflare — no new accounts needed. Tradeoff: the tunnel is
only live while the dev machine and `cloudflared` are running, so it's a dev
convenience, not a substitute for the always-on Fly deploy Stage 0 actually
requires to be marked done. See `docs/DEPLOY.md` §1 for setup and
`docs/KNOWLEDGE.md` for current status.

---

## ADR-0005: IP-based room rate limits deferred to Stage 6, not built in Stage 1

**Date:** 2026-09-04
**Stage:** 1

**Context:** Spec §6 lists per-IP room creation limits (≤20/hour) and
concurrent-room limits (≤5/IP) as server-enforced. Stage 1's own "done when"
criteria (spec §8) only asks for create/join/expire correctness under unit
tests, and the spec's staged plan puts general abuse hardening in Stage 6.
Building IP-based rate limiting now would mean building a rate-limiter
component with no consumer yet exercising it under real traffic patterns.

**Decision:** Implement the room domain (`RoomRegistry`, `Room`,
`Participant`) in Stage 1 without IP-based creation/concurrency limits.
`Participant.ip` is still captured at join time so Stage 6 has the field to
key a limiter off; the limiter itself is Stage 6 scope.

**Consequences:** Until Stage 6, `RoomRegistry.createRoom()` has no per-IP
cap — acceptable for local development but not for anything internet-facing.
This must land before Stage 7 sign-off (spec §9 requires all §6 limits
enforced server-side). Tracked as a Stage 6 task, not re-added to
`KNOWLEDGE.md` since it's already accounted for in the spec's own stage plan.

---

## ADR-0006: Spring Boot 4.1 ships Jackson 3.x — `tools.jackson.*`, not `com.fasterxml.jackson.*`

**Date:** 2026-09-04
**Stage:** 2

**Context:** Writing the WebSocket protocol handling (Stage 2) needed
`ObjectMapper`/`JsonNode` for the JSON control messages in spec §5. The
`dependency:tree` output shows `spring-boot-starter-webmvc` pulls in
`tools.jackson.core:jackson-databind:3.1.4`, not the `com.fasterxml.jackson.core`
groupId used by Jackson 2.x — Spring Boot 4.1 has moved to Jackson 3, which
renamed its Java package root from `com.fasterxml.jackson.*` to
`tools.jackson.*` (only `jackson-annotations` stays under `com.fasterxml`).
This wasn't previously called out — ADR-0001 flagged Spring Boot 4.x's Maven
artifact-id changes but not this package rename, since it hadn't been hit yet.

**Decision:** Import `tools.jackson.databind.ObjectMapper` /
`tools.jackson.databind.JsonNode` throughout the backend, not the `com.fasterxml`
equivalents. Also use Jackson 3's renamed `JsonNode.asString(default)` instead
of the now-deprecated `asText(default)`.

**Consequences:** Any future code, snippet, or dependency added by pattern-matching
against Jackson 2.x tutorials/docs (the overwhelming majority of what's publicly
documented) will need this substitution. Records serialize out of the box with
Jackson 3's default `ObjectMapper` — no extra module needed, verified via the
`ws` package's unit tests.

---

## ADR-0007: Added `POST /api/rooms` — not in spec §5, but required for the app to function

**Date:** 2026-09-04
**Stage:** 1 (retrofit) / 3

**Context:** Spec §5 defines the WebSocket protocol assuming a room already
exists, and spec §4's domain model covers room creation at the registry
level, but no part of the spec defines how a room actually gets minted before
a creator has a code to share. The prototype (`quickdot.html`) generates codes
entirely client-side with no backend, which doesn't apply once creation must
be server-authoritative (the client is never trusted — `CLAUDE.md`). Without
some HTTP entry point, `RoomRegistry.createRoom()` is unreachable from outside
the process.

**Decision:** Add `RoomController` (`room` package) exposing
`POST /api/rooms` → `{code, expiresAt}`, calling `RoomRegistry.createRoom()`
directly. This is also the natural home for the per-IP room-creation rate
limit deferred to Stage 6 (ADR-0005) — that limit attaches to this endpoint.

**Consequences:** The Angular "Create a room" flow (Stage 5) calls this
endpoint, then opens the WebSocket connection with the returned code. No spec
change needed — this fills an implementation gap the spec's staged
description didn't spell out, rather than contradicting it.

---

## ADR-0008: MIME sniffing via a curated dangerous-type set, not an extension↔MIME cross-reference

**Date:** 2026-09-04
**Stage:** 4

**Context:** Spec §6 requires rejecting a file "if the sniffed type is
executable or contradicts a claimed-safe type" — e.g. an `.exe` renamed to
`.png` to dodge the extension blocklist. `org.apache.tika.Tika.detect(byte[])`
(tika-core 4.0.0, magic-byte detection only — no `tika-parsers` needed)
reliably identifies these from a small header sample: confirmed empirically
that an MZ header detects as `application/x-msdownload`, an ELF header as
`application/x-executable`, and a `#!/bin/bash` shebang as `application/x-sh`.
Building a full extension↔MIME cross-reference matrix (to catch every
possible "declared extension doesn't match sniffed type" mismatch) would be
substantially more code for marginal additional coverage beyond "is this
thing actually an executable/script."

**Decision:** `relay.MimeSniffer` detects the MIME type from magic bytes only
(never the filename or declared type) and rejects it against a curated
`DANGEROUS_MIME_TYPES` set (PE/ELF/Mach-O executables, shell scripts, JARs).
The sniff runs once, on the first chunk of a transfer (spec: `file-start`
carries no bytes, so that's the first point any exist to sniff), and that one
chunk is the only bytes ever held in memory — full-file buffering is never
needed since the check only needs a small header sample.

**Consequences:** This catches the classic disguise attack (executable
renamed to an allowed extension) but doesn't catch every declared-vs-sniffed
MIME *mismatch* that isn't inherently dangerous (e.g. a `.txt` that's
actually a `.png` — mislabeled but harmless). Acceptable for v1: the safety
goal is blocking executables/scripts, not perfect type-declaration honesty.

---

## ADR-0009: `@SpringBootTest` needs `RANDOM_PORT`, not the default MOCK environment

**Date:** 2026-09-04
**Stage:** 4

**Context:** Adding `ServletServerContainerFactoryBean` (`ws.WebSocketConfig`,
to size the WebSocket frame buffers for one 256 KB chunk) broke
`QuickdotApplicationTests.contextLoads` with `IllegalStateException:
Attribute 'jakarta.websocket.server.ServerContainer' not found in
ServletContext`. That bean only resolves against a real JSR-356 container —
the default `@SpringBootTest` web environment (`MOCK`) never starts one.

**Decision:** Changed `QuickdotApplicationTests` to
`@SpringBootTest(webEnvironment = WebEnvironment.RANDOM_PORT)`, which boots
an actual embedded Tomcat and satisfies the attribute lookup.

**Consequences:** The context-load smoke test is slightly slower (a real
server starts) but now actually proves the app boots the way it will in
production, which `MOCK` never fully did anyway.

---

## ADR-0010: Permissive CORS on `/api/**`, same rationale as the WebSocket origin policy

**Date:** 2026-09-04
**Stage:** 5

**Context:** Stage 5 wired the Angular `RoomApiService` to `POST /api/rooms`.
In local dev the Angular dev server (`localhost:4200`) and the backend
(`localhost:8080`) are different origins, so the browser blocked the request
until CORS was configured — the same cross-origin situation `ws.WebSocketConfig`
already documented for the WebSocket handshake (`setAllowedOriginPatterns("*")`,
Stage 2), just hitting a plain REST endpoint instead of a socket upgrade.

**Decision:** Added `AppConfig.addCorsMappings` (`web` package),
allowing all origins on `/api/**` for `GET`/`POST`. Marked with the same
`TODO(Stage 6)` convention as the WebSocket config.

**Consequences:** `/api/rooms` is callable cross-origin from anywhere until
Stage 6 locks both this and the WebSocket origin check to the exact
production frontend origin (spec §6) — tracked there, not re-added to
`KNOWLEDGE.md` since it's already spec'd as Stage 6 scope.

---

## ADR-0011: Stage 5 UI ships zoneless, room code in the URL path instead of a hash

**Date:** 2026-09-04
**Stage:** 5

**Context:** The Angular 22 scaffold from Stage 0 has no `zone.js` dependency
(confirmed: absent from `package.json` and `angular.json`'s build options),
meaning change detection runs on signals only, with no zone patching
`setTimeout`/`WebSocket` callbacks. Separately, the prototype (`quickdot.html`)
identifies a room via a URL *hash* (`#CODE`) purely because it needed
something to survive a refresh with zero backend involvement (it also used
`BroadcastChannel` to simulate a server, which doesn't apply once there's a
real one).

**Decision:** (1) All room state in `core/room.service.ts` is a signal, and
every async entry point (WebSocket message/close handlers, the TTL
`setInterval`) writes to signals directly rather than relying on zone-triggered
change detection. (2) The room code lives in the Angular route path
(`/r/:code`), not a hash — this makes "auto-rejoin on refresh" (spec Stage 5)
fall out of normal routing for free, and gives the code a real, linkable URL
segment.

**Consequences:** Any future component touching room state must use signals
(a plain mutated class field won't trigger a re-render). Refreshing `/r/:code`
rejoins as a brand-new participant (new id, new fun name) rather than
resuming a prior session — consistent with spec §1's "no accounts, no
identity" and with the protocol (spec §5) having no session-resume concept.

---

## ADR-0012: One `app.allowed-origin` property drives both the WebSocket origin check and CORS

**Date:** 2026-09-04
**Stage:** 6

**Context:** Stage 6 requires locking the WebSocket handshake's `Origin`
check and the `/api/**` CORS policy to the exact production frontend origin
(spec §6), replacing the `*`/permissive settings ADR-0010 and Stage 2's
`WebSocketConfig` used as a stopgap. Both checks need to agree on the same
origin, and that origin differs by environment (Angular dev server locally,
the real Cloudflare Pages domain in production).

**Decision:** A single `app.allowed-origin` property (`WebSocketConfig` and
`AppConfig` both read it) defaults to `http://localhost:4200` in
`application.properties` and is overridden via the `APP_ALLOWED_ORIGIN` env
var everywhere else — Fly.io sets it via `flyctl secrets set` (see
`docs/DEPLOY.md`). `setAllowedOrigins(...)` (exact match) replaces
`setAllowedOriginPatterns("*")`.

**Consequences:** Local `mvnw spring-boot:run` + `ng serve` keeps working
with zero setup, matching `CLAUDE.md`'s emphasis on testing the golden path
locally. Forgetting to set `APP_ALLOWED_ORIGIN` in a real deployment means
the deployed frontend can't connect at all (fails loud, not open) — verified
end-to-end in `OriginCheckIntegrationTest` (a real embedded server + a real
WebSocket client, since the origin check runs in Spring's handshake
interceptor before the handler ever sees the connection — this couldn't be
covered by the existing mocked-session unit tests in
`QuickDotWebSocketHandlerTest`).

---

## ADR-0013: Metadata audit log — hashed IP, running file digest, own rolling appender

**Date:** 2026-09-04
**Stage:** 6

**Context:** Spec §6 requires metadata-only logging for abuse response:
"timestamp, room code, a hashed/truncated IP, file hash + size + type,"
never message/file content, with 30-day retention then purge. Nothing about
this can reuse Spring's default request logging (it would either log too
little to be useful for abuse response, or risk logging content/full IPs).

**Decision:** A dedicated `audit.AuditLog` component logs three metadata
events (`room_created`, `participant_joined`, `file_relayed`) through an
SLF4J logger named `ca.amartian.quickdot.audit`, routed by
`logback-spring.xml` to its own `RollingFileAppender`
(`logs/audit.log`, daily rotation, `maxHistory=30`, `additivity="false"` so
it never also lands in the general application log). IPs are hashed via
`audit.IpHasher` — SHA-256(salt + ip), truncated to 12 hex chars — using a
salt from `app.ip-hash-salt` (env `APP_IP_HASH_SALT` in every non-dev
environment; must stay stable across deploys so repeat-offender correlation
within the retention window keeps working). File hashes come from a running
`MessageDigest` now carried on `relay.FileTransfer`, updated per chunk
alongside the existing byte counter (`FileTransfer.addBytes` takes the chunk
bytes, not just a length, precisely so it can feed the digest) and finalized
once at `file-end` — no additional buffering, since a digest is O(1) memory
regardless of file size.

**Consequences:** `FileTransfer`'s constructor and `addBytes` signature
changed (now takes the declared MIME type and the chunk bytes respectively)
— both call sites were internal to Stage 4's code plus its tests, updated
alongside this. The raw (non-hashed) IP still lives in `room.Participant` in
memory for the life of a connection (Stage 1 design, unchanged) — only the
audit *log* ever sees the hashed form; the raw address is never written to
disk anywhere.

---

## ADR-0014: Reconnect UI retries with capped backoff, keeps the feed, no give-up state

**Date:** 2026-09-04
**Stage:** 6

**Context:** Spec §7 asks for "WebSocket disconnect/reconnect handling with
a visible 'reconnecting…' state." An unexpected socket drop (backend
restart, network blip) previously left `RoomService.connectionState` stuck
at `'closed'` with no recovery — the Stage 5 UI had no way to distinguish
"the room is gone" (server rejected the connection: `ROOM_NOT_FOUND`/
`ROOM_FULL`) from "the connection dropped but the room might still be
there."

**Decision:** `RoomService` now tracks `intentionalClose` and a reconnect
attempt counter. An unrequested socket close/error (i.e., not from `leave()`
and not following a fatal server error) sets `connectionState` to
`'reconnecting'` and retries the same room code after a capped
exponential backoff (1s/2s/4s/8s, then holding at 8s). A successful
reconnect does **not** clear `items`/`participants` the way a fresh
`connect()` does — only the socket is replaced, so the visible chat history
survives a blip. There's no separate "give up" state or retry limit;
retries continue until either the connection recovers or the room's TTL
elapses (the existing TTL-expiry effect already navigates away at that
point), which avoids inventing a second termination condition.

**Consequences:** A reconnect always gets a new participant id/name from the
server — consistent with ADR-0011 (no session-resume concept in spec §5).
The composer's Send/Attach buttons are disabled whenever
`connectionState() !== 'open'` so a message typed during a reconnect gap
isn't silently dropped by `sendText`/`sendFile`'s existing `isOpen()` guard.

## ADR-0015: Fly.io backend locked to one always-on shared-cpu-1x/512MB machine

**Date:** 2026-09-27
**Stage:** 0 (deploy)

**Context:** QuickDot is a portfolio tool with low, bursty traffic. Fly.io
bills per machine-second, per GB of egress (by region tier), and for extras
like dedicated IPv4 and volumes. A default `fly launch` provisions two
machines for HA, and autostart/autoscaling settings can spin up more — both
make the monthly bill unpredictable for no real benefit at this scale.
Spec §2 also already assumes a single instance (all room state is in memory,
so a second machine would split rooms anyway).

**Decision:** `backend/fly.toml` pins the backend to a single always-on
machine: `[[vm]] size = "shared-cpu-1x", memory = "512mb"`,
`auto_stop_machines = false`, `auto_start_machines = false`,
`min_machines_running = 1`, region `yyz` (North America egress tier). No
`[mounts]` (no volumes — nothing is persisted) and no dedicated IPv4 (the
included shared IPv4 + IPv6 suffice). The heap is capped with
`JAVA_TOOL_OPTIONS = "-XX:MaxRAMPercentage=70"` so the JVM sizes itself to
the 512MB container instead of OOMing. fly.toml has no max-machine-count
key, so the one-machine cap is enforced procedurally: the app is created
with `flyctl apps create` (never `fly launch`), deployed with
`flyctl deploy --ha=false`, and verified with `flyctl machines list`
(docs/DEPLOY.md §2).

**Consequences:** Target cost ~$4-7 USD/month, predictable. No redundancy:
a host failure or deploy means brief downtime and drops all live rooms —
acceptable given rooms are ephemeral by design. With `auto_start_machines =
false`, if Fly stops the machine for host maintenance the proxy won't wake
it; the machine's restart policy still covers process crashes. Scaling up
later is a deliberate config change plus a new ADR, not something that can
happen by accident.

## ADR-0016: Frontend hosted on Cloudflare Workers static assets, not Pages

**Date:** 2026-09-28
**Stage:** 0

**Context:** Spec §2 names Cloudflare Pages for the frontend. Connecting
the repo through Cloudflare's current dashboard Git flow created a Worker
(`quickdot.jeremy25anya.workers.dev`) rather than a Pages project, which
served an empty 404 on every path because it had no assets configuration.
Cloudflare now directs new static sites to Workers static assets and ships
new features there; Pages remains supported.

**Decision:** Keep the Worker. `frontend/wrangler.jsonc` points it at
`./dist/frontend/browser` with `not_found_handling:
"single-page-application"` so `/r/:code` deep links resolve to
`index.html`. Build settings: root `frontend`, `npm run build`,
`npx wrangler deploy`, `NODE_VERSION=24`. Custom domain
`quickdot.amartian.ca` is attached to the Worker.

**Consequences:** Functionally equivalent to Pages for this app — same
edge network, $0 (static asset requests are free and unmetered), same
custom-domain/TLS handling. SPA fallback is explicit config instead of
Pages' implicit behavior. Stage 7's custom 404 page will need to account
for this: with SPA fallback on, unknown paths render the Angular app, so the
404 should be an Angular route (the existing `**` wildcard) rather than a
static `404.html`. Spec §2's intent (static frontend on Cloudflare's edge)
is met; only the product name differs.

## ADR-0017: Sentry scrubs in-process; exception messages never leave

**Date:** 2026-09-28
**Stage:** 6

**Context:** Spec §3/§7 want Sentry on both halves, "errors only, no PII",
and the non-negotiables forbid ever logging content. Default Sentry SDKs
attach request URLs, headers, user IPs, console output and DOM-click
selectors, and exception messages can quote their input (a browser's
`JSON.parse` error echoes the text; parser libraries do the same). Room codes
appear in URLs (`/r/CODE`, `/ws/CODE`) and in Spring's WebSocket error log
line, and a code is a live credential for its room for up to 30 minutes.

**Decision:** Scrub in our own code before anything is sent, rather than
relying on Sentry's server-side scrubbing (which is on too, as a backstop).
Backend `monitoring.SentryScrubber` and frontend `core/sentry.ts` both:
drop request and user data; replace every exception message with
`[redacted]` (type + stack trace are kept, which is usually enough to find
the bug); rewrite room-code path segments to `:code` in messages and
breadcrumbs. No tracing, replay or session pings. Frontend console and
DOM-click breadcrumbs are removed (click breadcrumbs capture attributes like
`title`, which can be a file name). Backend log events come only from ERROR
logs; the audit logger is excluded by `additivity="false"`. An empty DSN
disables the SDK, so dev and tests send nothing.

**Consequences:** Some errors will be harder to diagnose without their
messages; if that bites, add targeted, content-free context (error codes,
sizes) at the throw site rather than loosening the scrubber. Our own log
messages still reach Sentry verbatim (after code redaction), so the existing
"never log content" rule is what keeps them clean.

## ADR-0018: Client IP from Fly-Client-IP (opt-in); per-IP room limits in the controller path

**Date:** 2026-09-28
**Stage:** 6

**Context:** The load test showed spec §6's per-IP room-creation limits
(≤20/hour, ≤5 concurrent) were never implemented. Separately, client IPs
came from the socket peer with no forwarded-header handling. Behind Fly's
proxy that's most likely the proxy's own address, so every audit-log IP hash
would be the same and any per-IP limit would throttle all users as one.

**Decision:** `web.ClientIpResolver` uses Fly's `Fly-Client-IP` header,
which Fly's proxy sets to the address it accepted the connection from. We
chose it over `server.forward-headers-strategy` + `X-Forwarded-For` because
it's a single value with no proxy-chain parsing. The header is trusted only
when `APP_TRUST_FLY_CLIENT_IP=true`, set in `fly.toml`. Everywhere else it's
ignored, so a client can't spoof it to dodge limits. The load test's
`--creation-limits` check sends a random spoofed header on every request, so
running it against production also shows whether Fly overwrites
client-supplied values.

`room.RoomCreationLimiter` holds the create path under one lock: reject if
the hashed IP has ≥5 unexpired rooms (`Room.creatorKey`), or ≥20 creations
in a sliding hour. Otherwise it records the creation and creates the room.
Rejections are HTTP 429 `{code: "ROOM_LIMIT", message}`. Keys are hashed
IPs, never raw addresses.

**Consequences:** "Concurrent" counts rooms until they expire or are swept.
A room that's never joined isn't reclaimed by the empty-room grace (that
starts when the last participant *leaves*), so it counts for its full 30-min
TTL. Normal use (create, then join immediately) isn't affected. Users behind
one NAT (an office, campus or carrier NAT) share the limits. Audit-log hashes
written before this deploy are all the proxy's and can't be used to tell
clients apart.

## ADR-0019: Close moves to the room header; file names truncate on their own line

**Date:** 2026-09-28
**Stage:** 5 (UI follow-up)

**Context:** On mobile, a long unbroken file name ran past the file chip and
was clipped by the screen edge instead of truncating. The chip's flex chain
had no `min-width: 0`, so it was held at the name's full width. The name and
size were also inline spans, and `text-overflow: ellipsis` has no effect on
an inline element. Separately, the prototype's bare "Close" button shared the
composer row, where it looked stranded and didn't say what it closed.

**Decision:** Add `min-width: 0` at each level (item, chip, text column) and
make the name and size block-level lines: the name truncates on line one,
"size · tap to save" sits on line two. Move Close out of the composer into
the header next to the countdown, labelled "Close room" (tooltip: "Close room
and wipe everything"). This is a deliberate departure from `quickdot.html`'s
layout: the header holds room-level actions (code, clock, close), and the
bottom bar is only for sending (attach, input, send).

**Consequences:** The composer is a single group. Close is further from the
thumb on mobile, which is acceptable for a destructive, infrequent action.
The pill's tap target is extended to ~44px with a pseudo-element, ahead of
the Stage 7 accessibility pass.

## ADR-0020: Stage 7: legal pages from the repo Markdown; accessibility fixes via tokens and live regions

**Date:** 2026-09-28
**Stage:** 7

**Context:** Stage 7 needs Privacy and Terms pages, link previews, a 404 page
and the `ACCESSIBILITY.md` pass. The legal drafts will keep changing (the
placeholders, then lawyer edits), and the accessibility audit listed specific
contrast failures and missing semantics.

**Decision:**
- **Legal pages** render `legal/*.md` at runtime with `marked` in a lazy
  `LegalPage` route, so the repo Markdown is the only copy. The Angular
  builder can't read outside `frontend/`, so `scripts/copy-legal.mjs`
  (npm `prebuild`/`prestart`) copies the files into the gitignored
  `public/legal/`. The drafts' "Not legal advice" note is addressed to the
  operator, so it's removed before rendering. The Privacy Policy now
  discloses Sentry (ADR-0017).
- **404** is an Angular `**` route, not a static `404.html`, because the
  Workers SPA fallback (ADR-0016) serves `index.html` for every unknown
  path.
- **Contrast:** `--ink-faint` is now decorative only; informational text
  uses `--ink-soft`. A new `--signal-text` (#A83420) is used for small rust
  text and links, and `--signal` is kept for dots, graphics and large text.
- **Semantics:** `header`/`main`/`footer` landmarks, a hidden `h1` on the
  room page, always-present toast live regions (`status` for info, `alert`
  for errors, which also get a ⚠ so they don't rely on color alone), and a
  hidden announcer for joins, leaves and the 2-minute warning. The announcer
  resets silently when our own participant id changes, so a reconnect
  doesn't announce everyone already in the room.
- **⋯ menu** follows the ARIA menu-button pattern: `aria-haspopup`/
  `aria-expanded`, focus moves to the first item on open, arrows/Home/End
  move, Esc closes and returns focus, Tab closes.
- **Targets:** icon buttons are 44px, and the 22px ⋯ glyph gets a 44px
  invisible hit area.

**Consequences:** The legal pages show the `{{...}}` placeholders until
they're filled, so they must be filled before launch (tracked in
KNOWLEDGE.md). Lighthouse accessibility is 100 on every route. The human
checks (screen reader, keyboard walkthrough, zoom) are still required and
tracked.

---

## ADR-0021: Report drafts an email to the abuse inbox instead of flagging server-side

**Date:** 2026-09-30
**Stage:** 7

**Context:** The per-message ⋯ menu's Report action was carried over from the
prototype as a placeholder: it only showed a toast ("Reported. In the live
app this flags the room for review.") and sent nothing anywhere. On the live
site that misleads someone reporting real abuse into thinking they were
heard. The Terms (§6) and Privacy Policy already name abuse@amartian.ca as
the reporting channel, and spec §6 requires a real reporting path.

**Decision:** Report opens a `mailto:abuse@amartian.ca` draft
(`core/report.ts`). The draft has the room code, an ISO timestamp, the item
kind, and for files the MIME type and exact byte size. Those are enough to
find the room and the matching `file_relayed` entry in the audit log
(ADR-0013). It never includes message text, file names or file contents.
The reporter describes what they saw in their own words, and the draft
points CSAM reports to Cybertip.ca as well. The toast names the address in
case no mail app catches the link.

**Alternatives considered:** A server-side `report` message written to the
audit log. That's smoother for the reporter, but nobody is notified unless
alerting is built too, so on its own it's a silent flag. It could be added
later alongside email.

**Consequences:** Reports land where someone is already committed to read
them, with no new backend surface. Reporters without a configured mail app
must copy the address from the toast.

---

## ADR-0022: v2 UI redesign ported from the new prototype; host can end a room for everyone

**Date:** 2026-10-09
**Stage:** 7 (post-launch polish)

**Context:** A redesigned single-file prototype (`index.html` at the repo
root, removed once ported) replaced the original look: light/dark/auto
theme, per-viewer participant colours, a header that collapses into one row
once someone joins, a room menu (copy/share link, copy code, layout, theme,
leave, end for everyone), a two-tap leave X, a "ledger" layout alongside
bubbles, drag-and-drop and paste anywhere, relative timestamps, and a
dismissable notice for a full room. The prototype ran on BroadcastChannel
between tabs, so some of its behaviour had no server behind it.

**Decision:**
- Port the UI into the existing Angular components and keep every live
  feature: server-backed rooms, reconnect, the screen-reader announcer and
  ARIA menu keyboard pattern, Report (ADR-0021), the 429 message, legal
  pages, 404, Sentry, and the small-phone headline fix.
- **End room for everyone needs the server.** `POST /api/rooms` now also
  returns a random 128-bit `hostToken`, kept only by the creating tab
  (sessionStorage, so it survives a refresh). The client sends
  `{type:"end-room", hostToken}`; `QuickDotWebSocketHandler` checks it in
  constant time (`Room.isHostToken`), sends `room-ended` (with the host's
  fun name) to everyone else, closes every connection, and removes the room
  (`RoomRegistry.end`), so later joins get `ROOM_NOT_FOUND`. A wrong token
  gets `NOT_HOST` and nothing changes. The token is never broadcast.
- Multiple files (multi-select, drop, paste) go through a client-side
  upload queue in `RoomService`, since the server allows one concurrent
  upload per connection (spec §6) and would otherwise reject the rest.
- Theme and layout are per-device conveniences in localStorage
  (`qd-theme`, `qd-layout`); an inline script in `index.html` applies the
  theme before first paint, and other open tabs follow changes.
- New dark tokens and participant colours were checked: every text pairing
  is at least 4.5:1 in both themes.
- The component-style budget rises from 4/8 kB to 14/20 kB: the room's
  styles are about 12 kB and load only with the room chunk.

**Not ported:** the prototype's `?demo` mode (sample room for screenshots;
it would need a fake RoomService, and it embedded a personal file name)
and its catch-up sync that replays earlier items to a newcomer (the server
relays and never holds content, so there's nothing to replay). Both are
logged in IDEAS.md.

**Consequences:** One new protocol message each way and one new response
field; old clients ignore them. A host who closes their tab loses the
ability to end the room for everyone, which matches "leaving drops host"
in the prototype. Human accessibility checks should cover dark mode and
the new menus.

## ADR-0023: Responsive layout fixes from a viewport sweep

**Date:** 2026-10-10
**Stage:** 7 (post-launch polish)

**Context:** Capturing README screenshots showed the fixed `quickdot●`
brandmark sitting on the landing kicker at iPhone size. A scripted sweep
(Playwright, 13 viewports from 320×568 to 1440×900 including landscape
phones, every page and room state) checked for overlaps, horizontal
overflow, clipped text, an off-screen composer and clipped menus. It found
seven problems:
1. Landing: brandmark overlaps the kicker on short and landscape screens.
2. Room header (≤440px): the mini countdown was the part that got cut off
   by the ellipsis, from 390px down; at 320px it vanished entirely.
3. Composer placeholder wrapped to two lines and was clipped at 320px.
4. 900–960px: the brandmark crowds the room header's left edge.
5. Landscape phones (≤500px tall): the waiting invite pushed the composer
   off-screen.
6. The ⋯ menu on the newest messages hung below the feed, hiding Report.
7. The composer textarea was 15px, so iOS Safari zoomed the page on focus.

**Decision:**
- Landing `.wrap` gets 72px top padding to clear the fixed brandmark.
- In the compact header, `.mename` is a flex row: your name truncates and
  the countdown (`.ttlmini`) never shrinks.
- Placeholder is single-line with an ellipsis; composer side padding drops
  to 8px at ≤360px.
- The in-room brandmark breakpoint moves from 900px to 960px.
- `@media (max-height: 500px)`: the waiting invite hides the link graphic,
  tightens spacing, shrinks the code card to 46px and hides the empty-feed
  hint.
- The message menu flips upwards when there's under 140px of feed below
  its trigger and more room above (`menuUp` signal, `.menu.up`).
- Textarea is 16px on coarse pointers (`@media (pointer: coarse)`).

**Consequences:** No behaviour change on desktop beyond the menu flip near
the bottom of the feed. Long fun names now show an ellipsis earlier on
small phones in exchange for an always-visible countdown.

## ADR-0024: Show an "update your browser" note instead of crashing on old browsers

**Date:** 2026-10-10
**Stage:** 7 (post-launch polish)

**Context:** Sentry reported `TypeError` thrown during bootstrap, inside
Angular's input-change tracking (`Object.hasOwn(...)`) while the root
template set `routerLink` on the footer links. `Object.hasOwn` needs Chrome
93, Safari 15.4 or Firefox 92; the bundle also uses `Array.prototype.at`
and our `crypto.randomUUID` (Firefox 95). On an older browser the app
crashed before rendering anything, so the visitor saw a blank page. Angular
22 doesn't support those browsers.

**Decision:** Don't polyfill piecemeal: older browsers also lack CSS the UI
relies on (`color-mix`, `:has`), so a "working" app would still look broken.
Instead the inline `<head>` script feature-detects the three APIs and sets
`data-unsupported` on `<html>`. A static note inside `<app-root>`, hidden by
default, becomes visible; Angular would replace it on bootstrap, but
`main.ts` skips bootstrap and `initSentry()` when the flag is set.

**Consequences:** Outdated browsers get a clear message instead of a blank
page, and these crashes stop reaching Sentry. Verified on a production
build with each API removed in turn: the note shows, nothing throws and no
Sentry request is made; a modern browser is unaffected. Plain-HTTP origins
other than localhost lack `crypto.randomUUID`, so they also get the note.

## ADR-0025: Landing page fits common laptop windows without scrolling

**Date:** 2026-10-10
**Stage:** 7 (post-launch polish)

**Context:** The landing page needed 764px of height on desktop, so common
laptop browser windows (1366×657, 1536×730, 1280×720) showed a scrollbar
with nothing to scroll to. ADR-0023's 72px top padding (to clear the fixed
brandmark) made it worse, even though on wide screens the brandmark sits
beside the hero, not above it.

**Decision:**
- The landing top padding that clears the brandmark (now 60px) applies only
  at ≤760px wide; wider screens use 32px, or 20px when ≤760px tall.
- The headline scales with height too: `clamp(26px, min(8.5vw, 8vh), 64px)`.
- At ≤760px tall the kicker, subhead and note margins tighten.
- The footer is one row at ≥640px wide, and its padding drops to 10/12px.

**Consequences:** No scrollbar from 1024×600 up to 1920×1080, or on a
390×664 phone. A 320×568 phone or a landscape phone still scrolls, since the
content is taller than those screens.

## ADR-0026: Centred toast region; theme toggle on the landing page

**Date:** 2026-10-10
**Stage:** 7 (post-launch polish)

**Context:** Toasts (e.g. "You left the room…") appeared right of centre.
`.toast` centred itself with `left: 50%; transform: translateX(-50%)`, but
its `rise` entry animation ends on `transform: none` with `fill-mode: both`,
which replaced the centring transform, so the toast's left edge sat at the
middle of the screen. Separately, the theme could only be changed from the
room menu.

**Decision:**
- Toasts render inside a fixed, full-width `.toaster` region (bottom 88px
  plus the safe-area inset, clear of the room composer) that centres them
  with flexbox. The toast itself has no positioning transform, so any
  animation is free to use `transform`. Both live regions (`status` and
  `alert`) stay always present inside it.
- Toast duration scales with length (2.5 s + 45 ms per character, capped at
  8 s), so a sentence-long message is readable; it used to be a flat 2.6 s.
- A sun/moon icon button sits top right on the landing page, level with the
  brandmark. It flips whichever theme is showing and saves the choice as an
  explicit light/dark preference (`PreferencesService.toggleTheme`, backed
  by a new `dark` signal holding the resolved theme). "Auto" stays available
  in the room menu.

**Consequences:** Verified at 1366×657 and 390×664: the toast is centred to
the pixel, and the theme toggle persists across reloads.

## ADR-0027: Bottom-left toast stack; landing spacing on an 8px rhythm

**Date:** 2026-10-10
**Stage:** 7 (post-launch polish)

**Context:** Feedback after ADR-0025/0026: toasts should sit out of the way
in the bottom-left corner like a chat log, not centred; the landing theme
toggle was too faint to notice; and ADR-0025's height breakpoints squeezed
the landing page (headline down to ~52px and gaps of 14–26px on a
1366×657 window) when the original sizes were preferred.

**Decision:**
- **Toasts:** `ToastService` keeps a list (max 3, newest last, each on its
  own timer; a repeated message restarts instead of duplicating). The
  `.toaster` region is fixed 16px from the bottom-left corner (plus safe-area
  insets), 96px up in a room so it clears the composer, at most 380px wide
  and slides in from the left. This follows the desktop snackbar pattern
  (e.g. Material): bottom-left, away from the centred content. The
  `status`/`alert` live regions are unchanged.
- **Theme toggle:** a raised 44px button (paper-raised fill, hairline
  border, shadow), matching the room's code chip, instead of a bare icon.
- **Landing spacing:** every vertical gap is a multiple of one unit `--u`
  on an 8px grid: kicker→headline 3u, headline→subhead 2u (they belong
  together), subhead→actions 5u, between actions 2u, actions→note 4u, page
  padding 4u. `--u` is 8px in windows ≥695px tall and eases linearly below
  (`clamp(4px, 3.6vh - 17px, 8px)`; phones ease slightly sooner). The
  headline is `clamp(26px, min(8.5vw, 9.6vh), 64px)`, so it stays 63–64px
  on a 657px-tall window. The ADR-0025 height breakpoints are gone; the
  one-row footer stays.

**Consequences:** At ≥695px tall the landing page matches the original
spacing (24/16/40/16/32 vs the original 22/18/40/14/34). No scrollbar from
1024×600 to 1920×1080 or on 360–414px phones, with at least 7px to spare
(16px at 1366×657). A 320×568 phone and landscape phones still scroll
because the content is taller than the screen.

## ADR-0028: Fix the room-ended hang; toasts never read their own signal

**Date:** 2026-10-29 · **Status:** Accepted

**Context:** Found while recording the demo video against production. When
the host ended a room, every other participant's tab froze. The room
component's `endedBy` effect calls `leaveWith()`, which calls
`ToastService.show()`. Since ADR-0027, `show()` read `this.toasts()` before
setting it, so the effect tracked the toast signal and re-triggered itself
without end (the same path covers room-expired and fatal-error). In a test
it ran the heap out of memory.

**Decision:** `show()` now uses `toasts.update(...)`, which doesn't create a
dependency. `toast.service.spec.ts` guards it: a `show()` call inside an
effect runs the effect exactly once.

**Consequences:** Needs a frontend redeploy to reach production (see
KNOWLEDGE.md). Any future service that is written to from an effect should
use `update()` rather than read-then-set.

## ADR-0029: Serialize every outbound WebSocket write; backpressure between sender and receiver

**Date:** 2026-11-22 · **Status:** Accepted

**Context:** Production Sentry showed two linked errors. QUICKDOT-API-1: an
`IllegalStateException` thrown from `KeepAliveScheduler.sendPing` inside
Tomcat's `WsRemoteEndpointImplBase` state check. QUICKDOT-WEB-5: a browser
`RangeError` in `getUint32` while decoding a chunk. A user sent a PDF
between two laptops; the sender saw it, the receiver never did, while plain
text kept arriving. The cause: a Tomcat WebSocket session allows one writer
at a time, and three threads wrote to the same session with no
coordination: the 20 s keep-alive ping (`scheduling-1`), text relays, and
file-chunk relays from the sender's handler thread. A multi-chunk file has
many chances to overlap a ping; a one-line text message almost never does.
When writes overlapped, Tomcat threw (API-1) or emitted a damaged frame
that the client's decoder choked on (WEB-5). The decoder threw out of
`onmessage`, so the file was never assembled.

A second, quieter problem sat behind it: the relay never slowed down for a
slow receiver. The browser queued the whole file on the socket, and the
server forwarded at the sender's speed. At 25 MB this was tolerable; at
100 MB it would grow unbounded queues.

**Decision:**
1. Every session is wrapped in Spring's `ConcurrentWebSocketSessionDecorator`
   when the participant joins (15 s send-time limit, 8 MB buffer limit). The
   wrapper is what `SessionRegistry` stores, so the keep-alive scheduler and
   the relay paths all write through it. The handler resolves the wrapper
   from a session attribute for the one session Spring hands in directly.
2. Backpressure: before forwarding a chunk, the handler holds the sender's
   read loop while a receiver's queue is above a 2 MB soft limit (up to
   10 s). Not reading from the sender's socket makes TCP, then the browser's
   `bufferedAmount`, push back on the sender. The 8 MB hard limit still
   drops a receiver that genuinely can't keep up, and its client reconnects.
3. The client decoder validates the frame (length, id bounds) and throws a
   typed `ChunkFrameError`; `handleMessage` catches it and malformed JSON,
   so one bad frame cannot break message handling.
4. The browser sender pauses while `socket.bufferedAmount` is above 4 MB.
5. When a sender disconnects mid-file, or a transfer is aborted, peers get a
   new `file-aborted {transferId}` and discard the partial file. Before,
   they held it indefinitely.

**Consequences:** `QuickDotWebSocketHandlerTest` has a test that runs pings
and a chunk relay concurrently against a socket that fails on overlapping
writes. It fails against the old wiring and passes now (checked by
temporarily bypassing the wrapper). Sends to a receiver that exceeds the
hard limit are dropped silently (`sendQuiet` swallows the wrapper's
`SessionLimitExceededException`), consistent with the existing best-effort
rule. A blocked sender thread holds one Tomcat worker for up to 10 s; rooms
cap at 8 participants, so this is bounded.

## ADR-0030: Albums and 100 MB files: acknowledged transfers, per-file status, byte budget

**Date:** 2026-11-22 · **Status:** Accepted

**Context:** Multi-selecting an album failed in three ways. The room
allowed 10 uploads per minute, so files 11 onward were refused. The
client sent `file-start` and immediately streamed chunks without waiting for
an answer, so a refused file still pushed its whole body at a server that
discarded it. And the refusal came back as a bare `error` with no
indication of which file, so the client showed a generic toast and left the
file looking sent. The product also wanted a path to 100 MB files.

**Decision:**
- **Protocol:** the server answers every valid `file-start` with
  `file-accepted {transferId}`. Every refusal and mid-transfer abort carries
  the `transferId` (`ErrorMessage.transferId`, null for non-file errors).
  The client sends no bytes until accepted. The new messages are mirrored in
  `protocol.ts` and listed in SPEC §5.
- **Client queue:** each selected file appears immediately as "Waiting to
  send", then shows "Sending n%" with a progress bar, or a per-file failure
  reason. One failing file no longer affects the others. A refused
  `RATE_LIMITED` file waits 4 s and retries (up to 20 times) instead of
  failing. A queued file waits up to 20 s for a dropped connection to
  return. Receivers see an incoming file with a progress bar from
  `file-start`, not only after the last byte.
- **Limits** (spec §6 table updated; defaults, tune after load testing):
  max file 25 MB → **100 MB**; uploads per room 10 → **30 per minute**; new
  **1 GiB total declared bytes per room**
  (`relay.room.max-bytes`, `ROOM_BYTES_LIMIT`). The count limit exists to stop
  floods, not to cap an album; the byte budget is what actually bounds
  bandwidth per room now that a single file can be 100 MB. 200 items × 100 MB
  would otherwise be 20 GB in one 30-minute room. Reservations are rolled
  back if the file is refused later in the same check.
- 256 KB chunks and the WebSocket buffer sizing are unchanged.

**Consequences:** One extra round trip per file. The per-room limit means a
100 MB file at ~5 MB/s occupies a sender for ~20 s, and the one-upload-at-a-
time rule (spec §6) still serializes an album; this is by design for now (see
IDEAS.md for parallel streams). Receivers hold an in-flight file in browser
memory until `file-end`; at 100 MB that is acceptable on desktop but should
be revisited for low-memory phones (IDEAS.md). `legal/TERMS-OF-SERVICE.md`
and the landing/terms copy still say 25 MB and need the lawyer-reviewed
text updated by a human (KNOWLEDGE.md). Backend shipping needs a Fly
deploy and the frontend a Cloudflare Pages deploy, in that order, or old
clients will not understand `file-accepted` (they ignore unknown types and
send chunks immediately; the server accepts that, so ordering is safe in
either direction).

## ADR-0031: Count down from the server's time left; backend ships first

**Date:** 2026-12-09 · **Status:** Accepted

**Context:** The room countdown was server `expiresAt` minus the device
clock, so a slow device clock showed more than 30 minutes. Separately,
ADR-0030 said backend and frontend could ship in either order. That is wrong
in one direction: the new client sends no bytes until `file-accepted`, which
the old server never sends, so every file would time out.

**Decision:** `welcome` carries `remainingMs`, computed by the server; the
client adds it to its own clock. `expiresAt` stays for older clients. The
backend is deployed **before** the frontend is pushed to `main` (Cloudflare
deploys the frontend automatically on that push).

**Load test (local, `-Xmx358m` like production, 2026-12-09):** all limit
checks passed; 5 x 100 MB at once completed; 20 senders x 3 slow receivers
(80 connections) completed 60/60 with heap peaking near 300 MB. Memory grows
with slow receivers, not file size, so much beyond that is untested and
would be close to the cap. Not yet measured on the Fly machine's CPU.

## ADR-0032: Delivery receipts and targeted retry

**Date:** 2026-12-10 · **Status:** Accepted

**Context:** "Sent" only meant the uploader had finished. A file could fail to
reach someone with nobody knowing, and a receiver did not check that it had
every chunk.

**Decision:** A receiver checks size and chunk order at `file-end` and replies
`file-received {ok}`. The server forwards it to the uploader only, once per
recipient, and only from someone the file was actually sent to. The uploader
shows Delivered, "Didn't reach X" or, after 60 s of silence, "Not confirmed",
with **Retry**, which re-sends only to people present who haven't confirmed
(`file-start.to`). A retry reuses the transfer id so the receiver's row is
replaced; the server refuses a transfer id that another participant used.
Files are tracked per participant id, so after either side reconnects the
older send can no longer be confirmed and is offered for retry.

**Consequences:** The room holds transfer and participant ids in memory (no
content, nothing logged), at most one entry per item. A retry counts against
the room's byte, item and rate limits. A tab still running the previous build
never confirms, so its sender sees "Not confirmed" until it is refreshed.
Text messages are not covered.

## ADR-0033: Keep a copy on the user's device so a reload loses nothing

**Date:** 2026-12-10 · **Status:** Accepted

**Context:** A reload (often a phone reclaiming memory) lost every item, so
people had to send albums again and pay for the data twice. Having another
participant re-send was rejected as wasteful.

**Decision:** Each tab keeps its room's messages and files in IndexedDB
(`core/room-cache.ts`). "Nothing is persisted" still holds for the server;
this is the user's own device. The copy is restored only into the same room
instance (same server expiry), is scoped to the tab, is deleted on leave or
room end, and expired entries are purged when QuickDot next opens. Sends cut
off by a reload resume once someone is there to receive them. A connection
that closes without saying "leave" holds an empty room for 5 minutes instead
of 30 seconds (`room.dropped-grace-seconds`).

**Consequences:** If a tab is closed, not left, its copy stays on that device
until QuickDot is opened again after the room expires. Private windows or full
storage simply get no copy. After a reload a person has a new participant id,
so a partly confirmed file's Retry may re-send to someone who already has it.
Held rooms count toward the 5 open rooms per IP until reclaimed. The privacy
policy must say that a copy is kept on the device before this ships.

## ADR-0034: Select mode and bulk download

**Date:** 2026-12-10 · **Status:** Accepted

**Context:** Saving an album meant saving each track by hand. The owner wanted
a selection mode where moving up and down selects or deselects, with zip as an
option rather than the default.

**Decision:** Press and hold a file (or Ctrl/Cmd/Shift+click, or "Select" in
its menu) to start. A Select / Move / Deselect switch sets what the arrow keys,
the on-screen arrows and a drag down the circles do; dragging back undoes the
overshoot; a tap always flips one file. Download saves files one after another,
400 ms apart. Zip is built in the browser by a small writer of our own
(`core/zip.ts`, stored entries, no new dependency); names are stripped of path
characters. No folder picker. Everything is client-side.

**Consequences:** Browsers may ask once to allow multiple downloads. Phone
browsers vary in how they treat several downloads in a row; zip is the fallback.
Messages are not selectable.
