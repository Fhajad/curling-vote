# CLAUDE.md — Curling Vote

Project context for Claude Code. Keep this file updated as the codebase evolves.

---

## Project Overview

**Curling Vote** is a "Twitch Plays"-style crowd voting app for curling.
Spectators scan a QR code on a venue TV and vote on the next shot in real time.
The organizer controls the session from an admin panel; results appear live on the display page.

**Multi-game:** anyone can start a game from the landing page (`POST /api/games`). Each game has its
own 6-char code, admin key, voter token, sheets and timers, and is fully isolated from other games.
Hosted at https://curling.chrisgross.info (droplet, behind Apache).

Three voter categories per stone:
- **Shot Type** — Guard / Draw / Takeout (discrete)
- **Handle** — In Turn (L) / Out Turn (R) (discrete)
- **Line** — continuous 0–1 float representing distance from centre to 12-foot ring, displayed as a tap-on-house SVG

---

## Tech Stack

- **Node.js + Express** — static file server + REST-ish routes
- **Socket.io** — real-time bidirectional comms (no REST polling)
- **qrcode** npm package — generates voter QR at startup
- **dotenv** — `.env` for secrets/config
- **pm2** — process manager on the DigitalOcean droplet
- No build step; all JS is vanilla inline in HTML files

---

## File Structure

```
server.js            — Express + Socket.io server, all game logic
public/
  index.html         — Landing page: about, Start a new game, open a game by code
  game.js            — Shared by game pages: GAME_ID from /g/:id/…, header code badge,
                       showGameEnded(), watchGame(socket)
  ended.html         — 404 page for unknown/ended game codes
  display.html       — TV/projector view (/g/:id/display)
  admin.html         — Organiser controls (/g/:id/admin#k=KEY)
  voter.html         — Participant view (/g/:id/vote?t=TOKEN)
deploy/
  apache-curling.conf — Apache reverse-proxy vhost (incl. websocket rewrite)
.env.example         — Template for env vars
package.json         — deps: express, socket.io, qrcode, dotenv
```

---

## Environment Variables (`.env`)

| Variable | Required | Default | Notes |
|---|---|---|---|
| `PUBLIC_URL` | Yes | `http://localhost` | No trailing slash. Used in QR codes |
| `PORT` | No | 443 (SSL) / 80 (plain) | Production: `3001` behind Apache |
| `HOST` | No | `0.0.0.0` | Production: `127.0.0.1` so only Apache can reach it |
| `SSL_KEY` / `SSL_CERT` | No | — | Standalone HTTPS only (not used behind Apache) |
| `GAME_IDLE_MS` | No | 6h | End a game after this long with no admin action or vote |
| `GAME_MAX_AGE_MS` | No | 24h | Hard cap on game lifetime |
| `SWEEP_MS` | No | 5 min | How often expiry is checked |
| `MAX_GAMES` | No | 50 | Concurrent games |
| `MAX_CREATES_PER_IP` | No | 5 | New games per IP per hour (`req.ip`, trust proxy = loopback) |
| `STATS_TOKEN` | No | — | Turns on `/stats`. Without it, `/stats` and `/api/stats` return 404 |
| `STATS_FILE` | No | `data/stats.json` | Persistent usage history |

There is no global admin token any more — each game gets its own when created.

---

## Server Architecture

### HTTP routes

| Route | Purpose |
|---|---|
| `POST /api/games` | Create a game → `201 {gameId, adminToken}`; `429` rate limit, `503` full |
| `GET /api/games/:id` | `200 {exists, gameId, setup, sheets}` or `404` |
| `GET /g/:id/display\|admin\|vote` | Serve the page; unknown game → `404` ended.html; lower-case code → redirect |
| `/display.html`, `/admin.html`, `/voter.html`, `/vote` | Old single-game URLs → redirect to `/` |

### State

```js
games: Map<gameId, Game>

Game = {
  id,                 // 6 chars from CODE_ALPHABET (no 0/O/1/I/L)
  adminTokenHash,     // sha256 of the admin key; compared with timingSafeEqual
  voterToken,         // hex; in the QR url; rotate-token replaces it
  setupDone, sheetNames, sheets,   // what used to be global
  voterCount,         // connected voter sockets (cap 300)
  createdAt, lastActivity,         // expiry sweep uses these
}
```

Every function that used to read the globals now takes `game` as its first argument
(`publicSheet(game, id)`, `endVoting(game, id)`, `broadcastVotes(game, id)`, …).
`socket.data.game` is set in the handshake middleware. Socket handlers are wrapped in `live()`,
which ignores events once the game has been deleted.

`endGame(game, reason)` clears all sheet timers, emits `game-ended`, disconnects the game's sockets
and deletes it. It's called by the admin's `end-game` and by the expiry sweep.

**SheetState:**
```js
{
  phase: 'idle' | 'voting' | 'result',
  round: number,            // increments each stone
  countdown: number,        // configured voting duration (seconds)
  timeRemaining: number,
  colors: [colorA, colorB], // alternates each round; colors[0] = team 0, colors[1] = team 1
  stoneColor,               // derived: colors[(round-1) % 2]
  throwingTeam,             // derived: (round-1) % 2 — which team index is currently throwing
  votes: { type: {guard,draw,takeout}, handle: {in,out} },
  linePositions: Map<socketId, float>,  // 0–1
  winners: { type, handle, line },      // line is float avg or null
  voterState: Map<socketId, {type,handle,line,team}>,  // team is 0 or 1
  teamCounts: [n0, n1],     // computed from voterState on demand
  timer: setInterval handle,
}
```

### Vote Categories

```js
VOTE_CATEGORIES = {
  type:   { label, options: ['guard','draw','takeout'], labels: {...} },
  handle: { label, options: ['in','out'],               labels: {in:'In Turn (L)', out:'Out Turn (R)'} },
  line:   { label: 'Line', continuous: true },  // NOT discrete — float 0–1
}
```

The `continuous: true` flag is important — any code iterating `cat.options` must skip continuous categories or it will crash.

### Socket Handshake

Query: `{ role, gameId, adminToken? , token? }`. Errors (`connect_error` message):
`Game not found`, `Unauthorized` (admin), `Invalid voter token`, `Game is full`.

### Socket Rooms (all namespaced per game — use the `R.*` helpers, never raw names)

| Room | Members |
|---|---|
| `g:{id}` | every socket in the game (setup-complete, full-reset, game-ended) |
| `g:{id}:display` | display page sockets |
| `g:{id}:admin` | admin page sockets |
| `g:{id}:voter` | all voter sockets |
| `g:{id}:sheet:{sheetId}` | voters joined to a specific sheet |

`emitSheet(game, sheetId, event, payload)` sends to the sheet room + admin + display in one call.
**Never use bare `io.emit`**: it would reach every game.

### Key Socket Events

**Server → Client:**
| Event | Payload | Sent to |
|---|---|---|
| `init` | `{gameId, setup, sheets, sheetNames, categories, qr?}` | on connect |
| `setup-complete` | `{sheetNames, sheets}` | whole game |
| `state-update` | `publicSheet(sheetId)` | sheet room + admin + display |
| `votes-update` | `{sheetId, votes, totalVoters, teamCounts}` | sheet room + admin + display |
| `line-update` | `{sheetId, positions, avg}` | sheet room + admin + display |
| `timer-tick` | `{sheetId, timeRemaining}` | sheet room + admin + display |
| `sheet-joined` | `{...publicSheet, myTeam}` — `myTeam` is 0 or 1 | voter only |
| `vote-ack` | `{category, choice}` | voter only |
| `vote-line-ack` | `{position}` | voter only |
| `token-rotated` | `{url, dataUrl}` | admin only |
| `qr-update` | `{url, dataUrl}` | display only |
| `full-reset` | — | whole game |
| `game-ended` | `{reason}` | whole game (then sockets are disconnected) |

**Client → Server:**
| Event | Payload | Who |
|---|---|---|
| `join-sheet` | `{sheetId}` | voter |
| `vote` | `{sheetId, category, choice}` | voter |
| `vote-line` | `{sheetId, position}` | voter |
| `setup` | `{count, scheme, sheetColors}` | admin |
| `start-round` | `{sheetId, countdown}` | admin |
| `force-end` | `{sheetId}` | admin |
| `throw-complete` | `{sheetId}` | admin |
| `rotate-token` | — | admin |
| `reset-all` | — | admin |
| `end-game` | — | admin |

---

## Line Position Math

`pos` is always a float **0–1** where:
- `0` = centre (button)
- `1` = edge of 12-foot ring

Converting to feet/inches for display:
```js
function formatFtIn(pos) {
  if (pos == null) return '—';
  const totalIn = Math.round(pos * 12 * 12); // 0–144 inches
  const ft = Math.floor(totalIn / 12);
  const inches = totalIn % 12;
  return inches === 0 ? `${ft}'` : `${ft}' ${inches}"`;
}
```

`pos * 12` gives feet from centre (0–12).

---

## House SVG Design

ViewBox: `0 0 100 100`, centre at `(50, 50)`.
Scale: `46px = 12'`, so `1' = 3.833px`.

| Ring | Radius | Fill |
|---|---|---|
| 12-foot | 46 | `#0d2d50` (dark blue) |
| 8-foot | 30.7 | `#c8dff0` (white/light blue) |
| 4-foot | 15.3 | `#9b1c1c` (red) |
| Button | 3.8 | `#c8dff0` (white) |
| Centre dot | 1.5 | `#9b1c1c` |

Tee line: `<line x1="4" y1="50" x2="96" y2="50">`

**Broom dot position (x-axis only, y stays on tee line):**
```js
const side = handle === 'in' ? -1 : 1;   // in = left, out = right
const cx = 50 + side * pos * 46;
```

**SVG constants (duplicated in voter.html and display.html):**
```js
// voter.html
const H_CX = 50, H_CY = 50, H_SCALE = 46;

// display.html
const D_CX = 50, D_CY = 50, D_SCALE = 46;
```

**DOM IDs used for live manipulation:**

In voter.html:
- `#line-house-svg` — the interactive SVG element
- `#broom-dot` — gold `<circle>`, `cx` updated on drag
- `#avg-tick` — white `<line>`, `x1`/`x2` updated on line-update
- `#voter-dots` — `<g>` whose innerHTML is rebuilt on line-update
- `#result-house` — `<div>` populated with result house SVG

In display.html (per-sheet, prefixed with sheetId):
- `ldbar-{sheetId}` — the voting SVG element
- `voter-dots-{sheetId}` — `<g>` rebuilt on line-update
- `lavg-{sheetId}` — gold avg tick `<line>`

**House SVG sizes on display page:**
- Voting card: `240px / 200px / 160px` (1 / 2 / 3+ sheets)
- Result card: `480px / 360px / 270px` (1 / 2 / 3+ sheets)

---

## QR Code

- Generated per game on display/admin connect and on token rotation via `buildQR(game)`
- Size: 800×800px (dark `#0a1628`, light `#e8f4f8`)
- URL: `PUBLIC_URL/g/{gameId}/vote?t={voterToken}` (voter token always required)

## Usage Stats (`/stats`, `public/stats.html`)

- **Auth:** `STATS_TOKEN` env. `GET /api/stats` needs `Authorization: Bearer <token>`, which is compared by hashing both sides and using `timingSafeEqual`. With no token configured, both `/stats` and `/api/stats` return 404. The page takes the key from `#k=` once (it also listens for `hashchange`) and keeps it in `localStorage['cv-stats-key']`. A 401 clears it.
- **Persistence:** the `stats` object is loaded from `STATS_FILE` (default `data/stats.json`, gitignored). Saves are debounced by 2 s and written atomically (a `.tmp` file, then rename). It contains `totals`, `endedByReason`, `peakActiveGames`, `daily[YYYY-MM-DD]`, and `recent` (newest 300 finished-game summaries). Daily buckets older than 400 days are pruned.
- **Counters:**
  - `countStat()` bumps a total and, for games, stones and ballots, today's daily bucket.
  - Per game: `sheetsUsed` (the most sheets it ever had, so it survives Reset), `stones` (each `start-round`), `ballots` (a voter's *first* pick on a stone, via `countBallot`), `voterJoins` and `peakVoters`.
- `endGame()` calls `recordGameEnded()`. On SIGINT/SIGTERM (pm2 restart), `shutdown()` ends any running games with reason `server restart` and flushes stats. On Windows, a hard kill skips this, so those games are missing from `recent`.
- Live counts (`liveVoters`, `liveDisplays`, `liveAdmins`) come from Socket.io room sizes when the stats are requested.

## Per-Sheet Displays (`display?sheet=A`)

For venues with a TV at each sheet. Admin "Game Links" lists one link per sheet.
- **Server:** the display handshake carries `sheet`. It's validated by `sheetParam()` (1–2 alphanumeric characters, uppercased; anything else is ignored) and stored as `socket.data.sheet`. `buildQR(game, sheet)` then appends `&sheet=A` to the voter URL. On `rotate-token`, each display socket gets a QR built for its own pin.
- **display.html:** `ONLY_SHEET` and `mine(id)` filter `applySetup` down to the one sheet, so the existing size rules for 1 sheet give the large layout. `state-update` and `line-update` from other sheets are ignored. (`votes-update` and `timer-tick` already ignore sheets missing from `sheetsData`.) A pin for a sheet the game doesn't have shows a message on the setup overlay.
- **voter.html:** with `?sheet=A`, the voter auto-joins that sheet once (`pinPending`). This happens again after a `full-reset`. "All Sheets" still works.
- All sheet events still go to the whole display room; the filtering happens on the client.

## Admin Key Handling (admin.html)

- Created once by `POST /api/games`; the landing page builds `/g/{id}/admin#k={key}`.
- admin.html reads `#k=`, saves it to `localStorage['cv-admin-{id}']`, then strips the fragment
  with `history.replaceState`. A fragment is never sent to the server, so the key never shows up in access logs.
- "Copy admin link" rebuilds the `#k=` link for co-organizers. End Game clears the stored key.
- Display page shows QR in corner; click it to open a full-screen modal with print button
- Admin page also shows QR with rotate-token button

---

## Known Gotchas / Bug History

1. **`cat.options` undefined for `line`** — The `line` category has `continuous: true` and no `options` array. Any loop over `VOTE_CATEGORIES` that accesses `cat.options` without checking `cat.continuous` first will throw a TypeError. This previously caused the admin card to silently crash on every `state-update`, requiring a page refresh. Fix: always `if (cat.continuous) { ...; continue; }` before touching `cat.options`.

2. **`shotLabels[w.line]` float lookup** — `w.line` is a float (0–1), not a string key. Using it as an object key returns `undefined`. Always use `formatFtIn(w.line)` directly for display.

3. **Voters must rejoin sheet each round** — On `start-round`, all `voterState` entries are reset to `{type:null, handle:null, line:null}` so existing voters can re-vote without physically navigating away. voter.html listens for `state-update` with `phase:'voting'` and calls `buildCategoryUI()` to re-render.

4. **`voter-dots` shows right-half only** — The server doesn't expose which side (in/out) other voters chose, so all live voter dots on the display are shown on the right (out) half of the tee line. Only the current voter's broom dot respects the in/out side.

5. **Team-gated voting** — When a voter joins a sheet they are auto-assigned to team 0 or team 1 (balanced by count). The throwing team alternates each stone: `throwingTeam = (round - 1) % 2`. The server silently ignores `vote` and `vote-line` events from voters whose `team` doesn't match `throwingTeam`. voter.html shows a "not your turn" banner and disables buttons when locked out. `myTeam` is reset to null when the voter leaves the sheet (back button, full-reset, or disconnect).

---

## Deploy Workflow

**Local → Droplet:**
```bash
# On local machine (Windows)
cd "C:\Users\Chris\Claude Stuff\curling-vote"
git add <files>
git commit -m "..."
git push

# On DigitalOcean droplet (142.93.123.178 — shared with the Grav site on Apache)
cd /srv/curling-vote
git pull
npm install --omit=dev
pm2 restart curling-vote   # restart ends all running games (state is in memory)
```

**First-time droplet setup:** see README "Deployment". Summary: `.env` with `PUBLIC_URL`,
`PORT=3001`, `HOST=127.0.0.1`; `pm2 start server.js --name curling-vote`; Apache vhost from
`deploy/apache-curling.conf` (needs `proxy proxy_http proxy_wstunnel rewrite headers`);
`certbot --apache -d curling.chrisgross.info`. DNS is on Cloudflare (`curling` A/AAAA, DNS only).

---

## Color Palette (CSS vars, shared across pages)

```css
--bg:    #080e1c   /* deep navy background */
--bg2:   #0f1a2e   /* card background */
--ice:   #4fc3f7   /* light blue accent */
--slate: #1e2d45   /* border/divider */
--text:  #e8f4f8   /* primary text */
--muted: #7a9ab5   /* secondary text */
--gold:  #ffd700   /* highlights, avg markers, broom dot */
```

Stone colors: `red`, `yellow`, `blue`, `black`, `white`, `green`, `orange`, `purple`

---

## Updating This File

When making significant changes, update the relevant section(s) of this file in the same commit. Sections most likely to need updates:
- Socket events table (server.js changes)
- SVG sizes / constants (display.html / voter.html changes)
- Line position math (if range or formula changes)
- Known gotchas (new bugs discovered and fixed)
- Env vars (new config added)
