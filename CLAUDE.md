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

### Reservation Flow
- Uses `/remote_auth/newreservation` (not `/remote/newticket` which requires app-level device registration)
- Sushiro server has a bug: `newreservation` returns E010 even on success — we verify via `opentickets` endpoint
- Check-in code = last 4 digits of `ticketId`
- Time slots use `yyyyMMdd` date format and `HHmmss` time format
- Smart slot picker: exact match → auto-reserve; ±15min nearby → user picks; none → monitoring mode

### Monitoring
- Monitors are persisted and restored after service restarts
- Monitoring requires an explicit Taipei `targetDate` and `targetTime`; past targets are never rolled into the next day
- Targets sooner than the store's current wait are rejected before a monitor is created
- Each monitor polls store wait time at configurable intervals (30-300s)
- Configurable early/late window (how many minutes early or late is acceptable)
- Notification logic: `wait=0` → "go eat directly", `wait>0 && now+wait≈target` → "go take ticket"
- Account monitors carry `autoReserve`: each poll first checks `reservationtimeslots` and books the available slot closest to the target inside the early/late window, even while the store is closed; the wait-time notification remains active until then
- Auto-reserve uses the newest live session of the owning account; guests can never enable it, and monitors created before this feature stay off until toggled via `PATCH /api/monitor/:id`
- Slots the user declined in the slot picker are stored in `declinedSlots` and never auto-booked
- `pendingReservation` is persisted before the booking POST and checked against `opentickets` on the next poll, so a lost response or restart does not double-book
- E052, an authentication failure, a logged-out account, or 3 rejected bookings turn auto-reserve off with a notification; monitoring continues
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
- `newticket` (v2.0) requires hidden device registration via compiled Dart code — unusable from web
- `newticket` (v1.0 at `/api/1.0/`) works but creates tickets in a legacy queue that stores don't call
- `tabletype` valid values: `T` (table), `C` (counter), `P` (pair)
- `seatconfig` date format: `yyyyMMdd` (not `yyyy-MM-dd`)
