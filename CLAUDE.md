# CLAUDE.md

## Overview

SushiRoad is a web-based reservation and wait-time monitoring tool for Sushiro Taiwan (壽司郎). It reverse-engineers the official mobile app's API to provide store browsing, smart reservation, and ntfy.sh-based push notifications.

## Tech Stack

- **Backend**: Node.js + Express (`server.js`, port 3737)
- **Frontend**: Vanilla HTML/CSS/JS (no framework, `public/` directory)
- **API**: Proxies to Sushiro CRM at `https://crm-tw.akindo-sushiro.co.jp/api/2.0`
- **Push**: ntfy.sh JSON API for monitoring notifications
- **Deployment**: systemd (`sushiroad.service`) + Cloudflare Tunnel

## Build & Run

```bash
npm install
npm start        # production
npm run dev      # development (--watch)
```

No build step. Tests run with Node's built-in test runner. Static files are served directly by Express.

## Key Architecture Decisions

### Authentication
- Sushiro API uses HTTP Basic Auth with format `email@TW:password` (region appended to username)
- Login endpoint uses `application/x-www-form-urlencoded` (not JSON)
- Region is uppercase `TW`
- User-Agent must be `Dart/3.6 (dart:io)` to match the Flutter app
- SushiRoad login sessions last 365 days and survive service restarts
- Persistent sessions store only a SHA-256 token hash and an AES-256-GCM encrypted Basic Auth credential

### Go-Now Ticket (立即前往)
- `/remote/newticket` IS usable from the server. It needs `deviceId` (a generated UUID) + `googleregistrationid` (an FCM registration token) in the JSON body, plus `storeid, adult, child, tabletype, guid, region, customerid`. No Basic Auth, no separate device-registration endpoint, and the app has no Play Integrity/App Check, so a token obtained server-side is accepted.
- The FCM token is fetched with `fcm-push-receiver` (ESM; loaded via dynamic `import()`) using the app's Firebase config (`FIREBASE_CONFIG` in server.js, from the decompiled strings.xml). The legacy `push-receiver` no longer works (Google removed its endpoint 2024-06-20).
- One `deviceId`+token is generated once and persisted in `db.device`, then reused for every ticket.
- Account monitors carry `autoTicket`: when the monitor hits the optimal moment (the same condition that otherwise notifies "go take a ticket"), it calls newticket automatically and pushes the ticket number + check-in code. `pendingTicket` is persisted before the POST and reconciled via `/remote/opentickets?guid=` so a lost response or restart never takes two tickets. Status becomes `ticketed`.
- A rejected attempt is retried on the next poll, up to 3 times; if the next poll would miss the window, or retrying is pointless, the user is notified to take a ticket manually and the monitor ends.
- Taken tickets are stored in `db.tickets` and listed on the history tab through `GET /api/tickets`. `POST /api/ticket/cancel` picks `/remote/cancel` (go-now) or `/remote_auth/cancel` (reservation), and reports success only on `SUCCESS` or when the item is gone from the live list.
- Deleting a monitor never cancels its ticket or reservation. The monitor card therefore has its own cancel button for the booking, and deleting such a monitor asks for confirmation first
- Check-in code = last 4 digits of `ticketId`. Cancel a go-now ticket via `/remote/cancel` with `{ticketId, guid, storeid, region}`.

### Reservation Flow (預約 / go-later)
- Uses `/remote_auth/newreservation` (Basic Auth)
- Sushiro server has a bug: `newreservation` returns E010 even on success — we verify via `opentickets` endpoint
- Check-in code = last 4 digits of `ticketId`
- Time slots use `yyyyMMdd` date format and `HHmmss` time format
- Smart slot picker: exact match → auto-reserve; ±15min nearby → user picks; none → monitoring mode

### Monitoring
- Monitors are persisted and restored after service restarts
- Monitoring requires an explicit Taipei `targetDate` and `targetTime`; past targets are never rolled into the next day
- Targets outside the store's dining hours are rejected in the UI and by `POST /api/monitor`. Sushiro has no opening-hours field, so `GET /api/stores/:id/hours` derives each day's first and last start time from the `reservationtimeslots` grid, which also lists full slots
- Targets sooner than the store's current wait are rejected before a monitor is created
- Each monitor polls store wait time at configurable intervals (30-300s)
- Configurable early/late window (how many minutes early or late is acceptable)
- Notification logic: `wait=0` → "go eat directly", `wait>0 && now+wait≈target` → "go take ticket"
- The estimated seating time (`now+wait`) must fall between `target-earlyWindow` and `target+lateWindow`; when the queue is already too long for that, one "可能趕不上" warning is sent and monitoring continues
- When a monitor books or takes a ticket, the account's other monitors within 3 hours of the same target are cancelled, and only one of them may have a booking in flight
- Finished monitors are kept for 12 hours after `finishedAt`
- Account monitors carry `autoReserve`: each poll first checks `reservationtimeslots` and books the available slot closest to the target inside the early/late window, even while the store is closed; the wait-time notification remains active until then
- Auto-reserve uses the newest live session of the owning account; guests can never enable it, and monitors created before this feature stay off until toggled via `PATCH /api/monitor/:id`
- A monitor fails once the target is past by the late window (at least 5 minutes), or by 30 minutes when the store is closed or unreachable; every such failure sends an ntfy notification, including targets that expired while the service was down
- Slots the user declined in the slot picker are stored in `declinedSlots` and never auto-booked
- `pendingReservation` is persisted before the booking POST and checked against `opentickets` on the next poll, so a lost response or restart does not double-book. While that check cannot complete, auto-ticket is held and one warning is sent
- E052, an authentication failure, a logged-out account, or 3 consecutive rejected bookings turn auto-reserve off with a notification; monitoring continues. A poll that finds no bookable slot resets the count
- ntfy.sh notifications use JSON API to support UTF-8 titles
- Auto-generates ntfy topic from user email on login (first 8 chars + `-sushiroad`)
- Guests can use notification-only monitoring with a device token stored in localStorage
- Guest topic names receive a stable `_XXXX` uppercase alphanumeric suffix per chosen base name and device; new suffixes exclude `0`, `1`, `O`, `I`, and `L`
- Guest setup and manual account login show the final Topic confirmation dialog before continuing
- Once guest setup is complete, the device remembers guest notification mode and skips future login/topic prompts

### Security
- Per-IP login rate limiting (5/min)
- Monitor endpoints accept either account Session ownership or a device-scoped guest Bearer token
- Session tokens use 32 random bytes; raw tokens and Basic Auth values are never written to the database
- Runtime data is written with owner-only permissions, and persisted monitor records exclude session IDs
- ntfyTopic validated with regex `^[a-zA-Z0-9_-]{1,64}$`
- Max 3 active monitors per account or guest device
- URL params validated with strict integer regex
- Session cleanup cancels orphan monitors
- Geolocation coordinates validated before restoring from localStorage

### Persistence (Server)
- State lives in `data/sushiroad.db.json`, flushed to disk and replaced atomically
- The service refuses to start when that file is unreadable, instead of overwriting it with an empty database; repair or move the file, then restart

### Persistence (Browser)
- Session (sessionId + email) in localStorage
- Settings (ntfy topic, poll intervals, early/late window) in localStorage
- User geolocation saved and auto-restored on reload
- Reservation history (last 50 entries) in localStorage

## File Structure

```
server.js          # Express backend (API proxy + monitoring + ntfy)
public/
  index.html       # Main UI (tabs: stores, history, monitor, settings)
  app.js           # Frontend logic
  style.css        # Styles (mobile-first)
package.json
```

## Sushiro API Reference

Base URL: `https://crm-tw.akindo-sushiro.co.jp/api/2.0`

- `GET /info/storelist?guid=<uuid>&region=TW` — All stores with wait times
- `GET /info/reservationtimeslots?storeid=<id>&numpersons=<n>&guid=<uuid>&tabletype=T&region=TW` — Available slots
- `POST /remote/login` (form-urlencoded) — Login
- `POST /remote_auth/newreservation` (JSON + Basic Auth) — Create reservation
- `GET /remote_auth/opentickets?region=TW` (Basic Auth) — Active tickets/reservations
- `POST /remote_auth/cancel` (JSON + Basic Auth) — Cancel reservation

### Known API Quirks
- `newreservation` returns E010 (HTTP 500) even on success — must verify via `opentickets`
- `newticket` is usable from the server: its "device registration" is just a `deviceId` UUID + an FCM `googleregistrationid`, both sendable in the body (see Go-Now Ticket above)
- `newticket` (v1.0 at `/api/1.0/`) works but creates tickets in a legacy queue that stores don't call
- `tabletype` valid values: `T` (table), `C` (counter), `P` (pair)
- `seatconfig` date format: `yyyyMMdd` (not `yyyy-MM-dd`)
