# Curling Vote

"Twitch Plays"-style crowd voting for curling. Spectators scan a QR code shown at
the venue and vote on the next shot in real time.

Anyone can start a game from the landing page. Many games (clubs) can run at once,
each with its own code, admin link, sheets and voters. Games end when the organizer
closes them, or on their own after a period of inactivity.

Live at **https://curling.chrisgross.info**.

## Pages

| URL | Who uses it |
|-----|-------------|
| `/` | Landing page: what it is, **Start a new game**, open a game by code |
| `/g/CODE/display` | Big screen TV / projector at the venue (all sheets) |
| `/g/CODE/display?sheet=A` | A TV at one sheet: shows only that sheet, and its QR drops voters straight onto it |
| `/g/CODE/admin#k=KEY` | Organizer's device. The key is only in the link you get when you create the game |
| `/g/CODE/vote?t=TOKEN` | Participants, linked from the QR code |

## Quick Start (local)

```bash
npm install
PORT=3001 PUBLIC_URL=http://localhost:3001 node server.js
```

Open `http://localhost:3001`, click **Start a new game**, then open the display and
admin links it gives you.

---

## Deployment (droplet behind Apache)

The droplet already serves the main site with Apache on 80/443, so Curling Vote
runs on `127.0.0.1:3001` and Apache proxies the subdomain to it.

### 1. DNS (Cloudflare)

Add `A curling → <droplet IPv4>` and `AAAA curling → <droplet IPv6>`, both **DNS only**
(grey cloud) so certbot can reach Apache directly.

### 2. App

```bash
git clone git@github.com:Fhajad/curling-vote.git /srv/curling-vote
cd /srv/curling-vote
npm install --omit=dev
cp .env.example .env      # PUBLIC_URL, PORT=3001, HOST=127.0.0.1
pm2 start server.js --name curling-vote
pm2 save
```

### 3. Apache + HTTPS

```bash
sudo cp deploy/apache-curling.conf /etc/apache2/sites-available/curling.chrisgross.info.conf
sudo a2enmod proxy proxy_http proxy_wstunnel rewrite headers
sudo a2ensite curling.chrisgross.info
sudo apachectl configtest && sudo systemctl reload apache2
sudo certbot --apache -d curling.chrisgross.info
```

### Updating

```bash
cd /srv/curling-vote && git pull && npm install --omit=dev && pm2 restart curling-vote
```

Games live in memory, so a restart ends any running games.

---

## How a Game Works

1. **Start a game** on the landing page. You get a 6-character code, a display link and a private admin link.
2. **Admin** opens the admin link (it signs in automatically) and picks the sheet count (up to 16), naming and stone colours.
3. The display shows a QR code. Participants scan it, pick a sheet and get split into two teams.
4. **Each stone:**
   - Admin picks a countdown and clicks **Start Vote**.
   - The throwing team votes **Shot Type · Handle · Line**. They can change their votes until time runs out.
   - Display and admin show live vote bars and the countdown.
   - When time's up, the winning call is shown on the display.
   - Admin clicks **✓ Throw Complete** after the stone is delivered. Teams swap.
5. **Rotate QR** generates a new voter token and kicks current voters.
6. **Reset Everything** returns the game to setup (same code). **End Game** closes it for everyone.

## Usage Stats (`/stats`)

An operator-only dashboard. Set `STATS_TOKEN` in `.env` to turn it on; without it, `/stats` returns 404.
Open `https://curling.chrisgross.info/stats#k=<STATS_TOKEN>` once and bookmark it. The key is
remembered in that browser.

It shows:
- active games right now, with connected voters, TVs and admins, and which sheets are voting
- all-time totals: games started, stones voted, ballots cast, voter visits, the most games at once
- a chart of games started per day (30 days / 90 days / 1 year)
- the last 300 finished games: how long each ran, sheets, stones, ballots, peak voters, and how it ended

History is saved to `data/stats.json` (gitignored) and survives restarts. It doesn't store IP addresses, keys or anything else personal.

## Limits

| Limit | Default |
|---|---|
| Games running at once | 50 |
| New games per IP per hour | 5 |
| Sheets per game | 16 |
| Voters per game | 300 |
| Idle timeout | 6 hours |
| Maximum game age | 24 hours |

## Vote Categories

| Category  | Options |
|-----------|---------|
| Shot Type | Guard · Draw · Takeout |
| Handle    | In Turn (L) · Out Turn (R) |
| Line      | Drag on the house. The average distance from the button wins |

The winner for shot type and handle is the most-voted option. Ties go to the leader found first (there is no tiebreak round).
