require('dotenv').config();

const express = require('express');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

// ─── Config ────────────────────────────────────────────────────────────────────

const PUBLIC_URL = (process.env.PUBLIC_URL || 'http://localhost').replace(/\/$/, '');
const HOST       = process.env.HOST || '0.0.0.0';

const SSL_KEY  = process.env.SSL_KEY;
const SSL_CERT = process.env.SSL_CERT;
const USE_SSL  = !!(SSL_KEY && SSL_CERT && fs.existsSync(SSL_KEY) && fs.existsSync(SSL_CERT));

// Game lifecycle + abuse limits (overridable for testing)
const num = (v, d) => (Number.isFinite(parseInt(v)) ? parseInt(v) : d);
const GAME_IDLE_MS        = num(process.env.GAME_IDLE_MS,    6 * 60 * 60 * 1000); // 6h without activity
const GAME_MAX_AGE_MS     = num(process.env.GAME_MAX_AGE_MS, 24 * 60 * 60 * 1000); // 24h hard cap
const SWEEP_MS            = num(process.env.SWEEP_MS,        5 * 60 * 1000);
const MAX_GAMES           = num(process.env.MAX_GAMES,           50);
const MAX_CREATES_PER_IP  = num(process.env.MAX_CREATES_PER_IP,  5);   // per hour
const MAX_SHEETS          = 16;
const MAX_VOTERS_PER_GAME = 300;

// Usage analytics (operator-only). /stats is disabled unless STATS_TOKEN is set.
const STATS_TOKEN = process.env.STATS_TOKEN || '';
const STATS_FILE  = process.env.STATS_FILE || path.join(__dirname, 'data', 'stats.json');

// ─── Express + Socket.io ───────────────────────────────────────────────────────

const app = express();
app.set('trust proxy', 'loopback'); // Apache on the same host sets X-Forwarded-For

const PUBLIC_DIR = path.join(__dirname, 'public');
const page = file => path.join(PUBLIC_DIR, file);

// The game pages only make sense inside a game — send old direct links home.
app.get(['/display.html', '/admin.html', '/voter.html', '/vote'], (req, res) => res.redirect('/'));
app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

// HTTP → HTTPS redirect when SSL is active (standalone mode, no reverse proxy)
if (USE_SSL) {
  const redirectApp = express();
  redirectApp.use((req, res) => res.redirect(301, PUBLIC_URL + req.url));
  http.createServer(redirectApp).listen(80, () => console.log('HTTP redirect server running on port 80'));
}

const server = USE_SSL
  ? https.createServer({ key: fs.readFileSync(SSL_KEY), cert: fs.readFileSync(SSL_CERT) }, app)
  : http.createServer(app);

const io = new Server(server);

// ─── Constants ─────────────────────────────────────────────────────────────────

const VOTE_CATEGORIES = {
  type:   { label: 'Shot Type', options: ['guard', 'draw', 'takeout'], labels: { guard: 'Guard', draw: 'Draw', takeout: 'Takeout' } },
  handle: { label: 'Handle',    options: ['in', 'out'],                labels: { in: 'In Turn (L)', out: 'Out Turn (R)' } },
  line:   { label: 'Line',      continuous: true },  // stored as float 0–1, not discrete
};

// No look-alikes (0/O, 1/I/L) so codes can be read off a TV across the room
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_RE = /^[A-Z0-9]{6}$/;

// ─── Usage stats (persisted) ───────────────────────────────────────────────────
// Games live in memory, but the usage history is written to STATS_FILE so it
// survives restarts. No IPs, tokens or anything personal is stored.

const RECENT_LIMIT = 300;  // ended-game summaries kept
const DAILY_DAYS   = 400;  // daily buckets kept

function emptyStats() {
  return {
    since: new Date().toISOString(),
    totals: { gamesCreated: 0, stones: 0, ballots: 0, voterJoins: 0 },
    endedByReason: {},
    peakActiveGames: 0,
    daily: {},    // 'YYYY-MM-DD' → { games, stones, ballots }
    recent: [],   // newest first: ended-game summaries
  };
}

function loadStats() {
  try {
    const data = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8'));
    const base = emptyStats();
    return { ...base, ...data, totals: { ...base.totals, ...data.totals } };
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Could not read stats file, starting fresh:', err.message);
    return emptyStats();
  }
}

const stats = loadStats();
let statsSaveTimer = null;

function saveStatsNow() {
  clearTimeout(statsSaveTimer);
  statsSaveTimer = null;
  try {
    fs.mkdirSync(path.dirname(STATS_FILE), { recursive: true });
    const tmp = `${STATS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(stats));
    fs.renameSync(tmp, STATS_FILE);  // atomic replace, never a half-written file
  } catch (err) {
    console.error('Could not save stats:', err.message);
  }
}

const saveStatsSoon = () => { if (!statsSaveTimer) statsSaveTimer = setTimeout(saveStatsNow, 2000); };

const dayKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

/** Bump a total and today's bucket (if the field is tracked daily). */
function countStat(field, n = 1) {
  stats.totals[field] = (stats.totals[field] || 0) + n;
  if (field === 'gamesCreated' || field === 'stones' || field === 'ballots') {
    const key = dayKey();
    const day = stats.daily[key] || (stats.daily[key] = { games: 0, stones: 0, ballots: 0 });
    day[field === 'gamesCreated' ? 'games' : field] += n;
  }
  saveStatsSoon();
}

function pruneDaily() {
  const cutoff = dayKey(Date.now() - DAILY_DAYS * 86400000);
  for (const key of Object.keys(stats.daily)) if (key < cutoff) delete stats.daily[key];
}

function gameSummary(game, extra = {}) {
  return {
    gameId: game.id,
    createdAt: new Date(game.createdAt).toISOString(),
    lastActivity: new Date(game.lastActivity).toISOString(),
    sheets: game.sheetsUsed,  // most sheets this game was set up with (survives Reset)
    stones: game.stones,
    ballots: game.ballots,
    voterJoins: game.voterJoins,
    peakVoters: game.peakVoters,
    ...extra,
  };
}

function recordGameEnded(game, reason) {
  stats.endedByReason[reason] = (stats.endedByReason[reason] || 0) + 1;
  stats.recent.unshift(gameSummary(game, {
    endedAt: new Date().toISOString(),
    durationMin: Math.round((Date.now() - game.createdAt) / 60000),
    reason,
  }));
  stats.recent.length = Math.min(stats.recent.length, RECENT_LIMIT);
  pruneDaily();
  saveStatsSoon();
}

// ─── Games ─────────────────────────────────────────────────────────────────────

/** gameId → Game */
const games = new Map();

function newGameId() {
  for (;;) {
    let id = '';
    const bytes = crypto.randomBytes(6);
    for (const b of bytes) id += CODE_ALPHABET[b % CODE_ALPHABET.length];
    if (!games.has(id)) return id;
  }
}

const sha256 = s => crypto.createHash('sha256').update(String(s)).digest();

function createGame() {
  const id = newGameId();
  const adminToken = crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  games.set(id, {
    id,
    adminTokenHash: sha256(adminToken),
    voterToken: crypto.randomBytes(16).toString('hex'),
    setupDone: false,
    sheetNames: [],
    sheets: {},
    voterCount: 0,
    createdAt: now,
    lastActivity: now,
    // usage counters (for /stats)
    sheetsUsed: 0,
    stones: 0,
    ballots: 0,
    voterJoins: 0,
    peakVoters: 0,
  });
  countStat('gamesCreated');
  stats.peakActiveGames = Math.max(stats.peakActiveGames, games.size);
  return { gameId: id, adminToken };
}

function checkAdminToken(game, token) {
  if (!token) return false;
  return crypto.timingSafeEqual(sha256(token), game.adminTokenHash);
}

function getGame(rawId) {
  const id = String(rawId || '').toUpperCase();
  return CODE_RE.test(id) ? games.get(id) : undefined;
}

const touch = game => { game.lastActivity = Date.now(); };

// Room names — every broadcast goes through these so games never leak into each other
const R = {
  all:     g => `g:${g.id}`,
  display: g => `g:${g.id}:display`,
  admin:   g => `g:${g.id}:admin`,
  voter:   g => `g:${g.id}:voter`,
  sheet:   (g, sheetId) => `g:${g.id}:sheet:${sheetId}`,
};

/** Emit to a sheet's voters plus the game's admin + display sockets. */
function emitSheet(game, sheetId, event, payload) {
  io.to([R.sheet(game, sheetId), R.admin(game), R.display(game)]).emit(event, payload);
}

function clearGameTimers(game) {
  for (const sheet of Object.values(game.sheets)) {
    clearInterval(sheet.timer);
    sheet.timer = null;
  }
}

function endGame(game, reason) {
  clearGameTimers(game);
  games.delete(game.id);
  recordGameEnded(game, reason);
  io.to(R.all(game)).emit('game-ended', { reason });
  io.in(R.all(game)).disconnectSockets(true);
  console.log(`Game ${game.id} ended (${reason}). ${games.size} active.`);
}

// Expire idle / old games
setInterval(() => {
  const now = Date.now();
  for (const game of games.values()) {
    if (now - game.lastActivity > GAME_IDLE_MS) endGame(game, 'idle');
    else if (now - game.createdAt > GAME_MAX_AGE_MS) endGame(game, 'expired');
  }
}, SWEEP_MS).unref();

// ─── Sheet state ───────────────────────────────────────────────────────────────

function makeSheetState(colors = ['red', 'yellow']) {
  return {
    phase: 'idle',   // idle | voting | result
    round: 0,
    countdown: 30,
    timeRemaining: 0,
    colors,          // [colorA, colorB] — auto-alternates each stone
    votes: emptyVotes(),
    linePositions: new Map(),  // socketId → float 0–1
    winners: { type: null, handle: null, line: null },
    voterState: new Map(),  // socketId → { type, handle, line, team }
    timer: null,
  };
}

function getTeamCounts(sheet) {
  const counts = [0, 0];
  for (const state of sheet.voterState.values()) {
    if (state.team === 0) counts[0]++;
    else if (state.team === 1) counts[1]++;
  }
  return counts;
}

const throwingTeamOf = sheet => (sheet.round === 0 ? 0 : (sheet.round - 1) % 2);

function initSheets(game, names, sheetColors = {}) {
  game.sheetNames = names;
  game.sheets = {};
  for (const name of names) {
    const colors = Array.isArray(sheetColors[name]) ? sheetColors[name].slice(0, 2).map(String) : ['red', 'yellow'];
    game.sheets[name] = makeSheetState(colors);
  }
}

// ─── QR Code ───────────────────────────────────────────────────────────────────

const SHEET_RE = /^[A-Z0-9]{1,2}$/;

/** Optional ?sheet= pin for single-sheet displays; null when absent or malformed. */
const sheetParam = v => {
  const s = String(v || '').toUpperCase();
  return SHEET_RE.test(s) ? s : null;
};

function voterUrl(game, sheetId) {
  const sheet = sheetId ? `&sheet=${encodeURIComponent(sheetId)}` : '';
  return `${PUBLIC_URL}/g/${game.id}/vote?t=${game.voterToken}${sheet}`;
}

/** QR for the voter page; a sheet-pinned display gets a QR that drops voters straight onto its sheet. */
async function buildQR(game, sheetId = null) {
  const url = voterUrl(game, sheetId);
  const dataUrl = await QRCode.toDataURL(url, { width: 800, margin: 2, color: { dark: '#0a1628', light: '#e8f4f8' } });
  return { url, dataUrl };
}

// ─── Vote helpers ──────────────────────────────────────────────────────────────

function emptyVotes() {
  return {
    type:   { guard: 0, draw: 0, takeout: 0 },
    handle: { in: 0, out: 0 },
  };
}

function applyVoterDelta(sheet, category, newChoice, oldChoice) {
  if (oldChoice && sheet.votes[category][oldChoice] !== undefined) {
    sheet.votes[category][oldChoice] = Math.max(0, sheet.votes[category][oldChoice] - 1);
  }
  if (newChoice && sheet.votes[category][newChoice] !== undefined) {
    sheet.votes[category][newChoice]++;
  }
}

function findWinner(voteCounts) {
  let max = -1, winner = null;
  for (const [key, count] of Object.entries(voteCounts)) {
    if (count > max) { max = count; winner = key; }
  }
  return max > 0 ? winner : null;
}

const average = arr => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : null);

function endVoting(game, sheetId) {
  const sheet = game.sheets[sheetId];
  if (!sheet) return;
  clearInterval(sheet.timer);
  sheet.timer = null;
  sheet.phase = 'result';
  sheet.timeRemaining = 0;
  sheet.winners = {
    type:   findWinner(sheet.votes.type),
    handle: findWinner(sheet.votes.handle),
    line:   average([...sheet.linePositions.values()]),   // float 0–1, null if no votes
  };
  emitSheet(game, sheetId, 'state-update', publicSheet(game, sheetId));
}

/** Remove a voter's votes from one sheet (leaving it or disconnecting). */
function removeVoterFromSheet(game, sheetId, socketId) {
  const sheet = game.sheets[sheetId];
  const state = sheet?.voterState.get(socketId);
  if (!state) return;
  for (const cat of ['type', 'handle']) {
    if (state[cat]) sheet.votes[cat][state[cat]] = Math.max(0, sheet.votes[cat][state[cat]] - 1);
  }
  if (sheet.linePositions.delete(socketId)) broadcastLineUpdate(game, sheetId);
  sheet.voterState.delete(socketId);
  broadcastVotes(game, sheetId);
}

// ─── Serialisation ─────────────────────────────────────────────────────────────

function publicSheet(game, sheetId) {
  const s = game.sheets[sheetId];
  if (!s) return null;
  const linePos = [...s.linePositions.values()];
  const throwingTeam = throwingTeamOf(s);
  return {
    sheetId,
    phase: s.phase,
    round: s.round,
    countdown: s.countdown,
    timeRemaining: s.timeRemaining,
    colors: s.colors,
    stoneColor: s.colors[throwingTeam],  // auto-alternates
    throwingTeam,
    votes: s.votes,
    lineAvg: average(linePos),
    lineCount: linePos.length,
    winners: s.winners,
    totalVoters: s.voterState.size,
    teamCounts: getTeamCounts(s),
    categories: VOTE_CATEGORIES,
  };
}

const allSheetsPublic = game => game.sheetNames.map(id => publicSheet(game, id));

function broadcastVotes(game, sheetId) {
  const sheet = game.sheets[sheetId];
  if (!sheet) return;
  emitSheet(game, sheetId, 'votes-update', {
    sheetId,
    votes: sheet.votes,
    totalVoters: sheet.voterState.size,
    teamCounts: getTeamCounts(sheet),
  });
}

function broadcastLineUpdate(game, sheetId) {
  const sheet = game.sheets[sheetId];
  if (!sheet) return;
  const positions = [...sheet.linePositions.values()];
  emitSheet(game, sheetId, 'line-update', { sheetId, positions, avg: average(positions) });
}

// ─── HTTP API ──────────────────────────────────────────────────────────────────

const createLog = new Map(); // ip → [timestamps]

app.post('/api/games', (req, res) => {
  const ip = req.ip;
  const hourAgo = Date.now() - 60 * 60 * 1000;
  const recent = (createLog.get(ip) || []).filter(t => t > hourAgo);
  if (recent.length >= MAX_CREATES_PER_IP) {
    return res.status(429).json({ error: 'Too many new games from your network. Try again in a little while.' });
  }
  if (games.size >= MAX_GAMES) {
    return res.status(503).json({ error: 'The server is full right now. Try again later.' });
  }
  recent.push(Date.now());
  createLog.set(ip, recent);

  const created = createGame();
  console.log(`Game ${created.gameId} created. ${games.size} active.`);
  res.status(201).json(created);
});

// Prune the rate-limit log so it can't grow forever
setInterval(() => {
  const hourAgo = Date.now() - 60 * 60 * 1000;
  for (const [ip, times] of createLog) {
    const recent = times.filter(t => t > hourAgo);
    if (recent.length) createLog.set(ip, recent); else createLog.delete(ip);
  }
}, 10 * 60 * 1000).unref();

app.get('/api/games/:id', (req, res) => {
  const game = getGame(req.params.id);
  if (!game) return res.status(404).json({ exists: false });
  res.json({ exists: true, gameId: game.id, setup: game.setupDone, sheets: game.sheetNames.length });
});

// ── Operator analytics ────────────────────────────────────────────────────────
// GET /api/stats with `Authorization: Bearer <STATS_TOKEN>`. 404s entirely when no
// token is configured, so the endpoint doesn't advertise itself.

function checkStatsToken(req) {
  const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
  return !!m && crypto.timingSafeEqual(sha256(m[1]), sha256(STATS_TOKEN));
}

const roomSize = name => io.sockets.adapter.rooms.get(name)?.size || 0;

app.get('/api/stats', (req, res) => {
  if (!STATS_TOKEN) return res.status(404).end();
  if (!checkStatsToken(req)) return res.status(401).json({ error: 'Wrong stats key' });
  res.set('Cache-Control', 'no-store');

  const now = Date.now();
  const active = [...games.values()]
    .sort((a, b) => b.lastActivity - a.lastActivity)
    .map(g => gameSummary(g, {
      setup: g.setupDone,
      ageMin: Math.round((now - g.createdAt) / 60000),
      idleMin: Math.round((now - g.lastActivity) / 60000),
      liveVoters: roomSize(R.voter(g)),
      liveDisplays: roomSize(R.display(g)),
      liveAdmins: roomSize(R.admin(g)),
      votingSheets: Object.values(g.sheets).filter(s => s.phase === 'voting').length,
    }));

  res.json({
    now: new Date(now).toISOString(),
    since: stats.since,
    uptimeMin: Math.round(process.uptime() / 60),
    totals: stats.totals,
    endedByReason: stats.endedByReason,
    peakActiveGames: stats.peakActiveGames,
    daily: stats.daily,
    active,
    recent: stats.recent,
    limits: { maxGames: MAX_GAMES, idleMin: Math.round(GAME_IDLE_MS / 60000) },
  });
});

app.get('/stats', (req, res) => {
  if (!STATS_TOKEN) return res.status(404).sendFile(page('ended.html'));
  res.set('X-Robots-Tag', 'noindex');
  res.sendFile(page('stats.html'));
});

// Game pages
const GAME_PAGES = { display: 'display.html', admin: 'admin.html', vote: 'voter.html' };

app.get('/g/:id/:page', (req, res) => {
  const file = GAME_PAGES[req.params.page];
  if (!file) return res.status(404).sendFile(page('ended.html'));
  const game = getGame(req.params.id);
  if (!game) return res.status(404).sendFile(page('ended.html'));
  if (req.params.id !== game.id) {
    // Normalise lower-case codes so the page and socket agree
    return res.redirect(`/g/${game.id}/${req.params.page}${req.url.slice(req.path.length)}`);
  }
  res.sendFile(page(file));
});

app.get('/g/:id', (req, res) => res.redirect(`/g/${String(req.params.id).toUpperCase()}/display`));

// ─── Socket.io middleware ──────────────────────────────────────────────────────

io.use((socket, next) => {
  const { role, token, adminToken, gameId } = socket.handshake.query;
  const game = getGame(gameId);
  if (!game) return next(new Error('Game not found'));

  if (role === 'display') {
    socket.data = { game, role, sheet: sheetParam(socket.handshake.query.sheet) };
    return next();
  }

  if (role === 'admin') {
    if (!checkAdminToken(game, adminToken)) return next(new Error('Unauthorized'));
    socket.data = { game, role };
    return next();
  }

  // voter
  if (token !== game.voterToken) return next(new Error('Invalid voter token'));
  if (game.voterCount >= MAX_VOTERS_PER_GAME) return next(new Error('Game is full'));
  socket.data = { game, role: 'voter' };
  return next();
});

// ─── Socket.io connections ─────────────────────────────────────────────────────

io.on('connection', async (socket) => {
  const { game, role } = socket.data;
  socket.join(R.all(game));

  /** Wrap a handler so it's ignored once the game has ended. */
  const live = fn => (...args) => {
    if (games.get(game.id) !== game) return;
    try { fn(...(args.map(a => a ?? {}))); } catch (err) { console.error(`Game ${game.id}:`, err); }
  };

  // ── Display ────────────────────────────────────────────────────────────────
  if (role === 'display') {
    socket.join(R.display(game));
    socket.emit('init', {
      gameId: game.id,
      setup: game.setupDone,
      sheets: allSheetsPublic(game),
      sheetNames: game.sheetNames,
      categories: VOTE_CATEGORIES,
      qr: await buildQR(game, socket.data.sheet),
    });
    return;
  }

  // ── Admin ──────────────────────────────────────────────────────────────────
  if (role === 'admin') {
    socket.join(R.admin(game));
    touch(game);
    socket.emit('init', {
      gameId: game.id,
      setup: game.setupDone,
      sheets: allSheetsPublic(game),
      sheetNames: game.sheetNames,
      categories: VOTE_CATEGORIES,
      qr: await buildQR(game),
    });

    socket.on('setup', live(({ count, scheme, sheetColors }) => {
      if (game.setupDone) return;
      touch(game);
      count = Math.min(MAX_SHEETS, Math.max(1, parseInt(count) || 1));
      const names = scheme === 'letter'
        ? Array.from({ length: count }, (_, i) => String.fromCharCode(65 + i))
        : Array.from({ length: count }, (_, i) => String(i + 1));
      initSheets(game, names, (sheetColors && typeof sheetColors === 'object') ? sheetColors : {});
      game.setupDone = true;
      game.sheetsUsed = Math.max(game.sheetsUsed, names.length);
      io.to(R.all(game)).emit('setup-complete', { sheetNames: game.sheetNames, sheets: allSheetsPublic(game) });
    }));

    socket.on('start-round', live(({ sheetId, countdown }) => {
      const sheet = game.sheets[sheetId];
      if (!sheet || sheet.phase === 'voting') return;
      touch(game);
      clearInterval(sheet.timer);

      // Reset existing voter selections so voters already on the sheet can vote again
      for (const state of sheet.voterState.values()) {
        state.type = null; state.handle = null; state.line = null;
      }
      sheet.votes = emptyVotes();
      sheet.linePositions.clear();
      sheet.winners = { type: null, handle: null, line: null };
      sheet.phase = 'voting';
      sheet.round++;
      game.stones++;
      countStat('stones');
      sheet.countdown = Math.min(300, Math.max(5, parseInt(countdown) || 30));
      sheet.timeRemaining = sheet.countdown;

      emitSheet(game, sheetId, 'state-update', publicSheet(game, sheetId));

      sheet.timer = setInterval(() => {
        sheet.timeRemaining = Math.max(0, sheet.timeRemaining - 1);
        emitSheet(game, sheetId, 'timer-tick', { sheetId, timeRemaining: sheet.timeRemaining });
        if (sheet.timeRemaining <= 0) endVoting(game, sheetId);
      }, 1000);
    }));

    socket.on('force-end', live(({ sheetId }) => {
      touch(game);
      if (game.sheets[sheetId]?.phase === 'voting') endVoting(game, sheetId);
    }));

    socket.on('throw-complete', live(({ sheetId }) => {
      const sheet = game.sheets[sheetId];
      if (!sheet || sheet.phase !== 'result') return;
      touch(game);
      sheet.phase = 'idle';
      emitSheet(game, sheetId, 'state-update', publicSheet(game, sheetId));
    }));

    socket.on('rotate-token', live(async () => {
      touch(game);
      game.voterToken = crypto.randomBytes(16).toString('hex');
      const qr = await buildQR(game);
      io.in(R.voter(game)).disconnectSockets(true);
      io.to(R.admin(game)).emit('token-rotated', qr);
      // Each display gets a QR matching its own sheet pin (or the all-sheets one)
      for (const d of await io.in(R.display(game)).fetchSockets()) {
        d.emit('qr-update', d.data.sheet ? await buildQR(game, d.data.sheet) : qr);
      }
    }));

    socket.on('reset-all', live(() => {
      touch(game);
      clearGameTimers(game);
      game.sheets = {};
      game.sheetNames = [];
      game.setupDone = false;
      io.to(R.all(game)).emit('full-reset');
    }));

    socket.on('end-game', live(() => endGame(game, 'ended by organizer')));

    return;
  }

  // ── Voter ──────────────────────────────────────────────────────────────────
  socket.join(R.voter(game));
  game.voterCount++;
  game.voterJoins++;
  game.peakVoters = Math.max(game.peakVoters, game.voterCount);
  countStat('voterJoins');

  /** A "ballot" = a voter's first pick on a stone (later changes don't count again). */
  const countBallot = voterState => {
    if (voterState.type || voterState.handle || voterState.line != null) return;
    game.ballots++;
    countStat('ballots');
  };

  socket.emit('init', {
    gameId: game.id,
    setup: game.setupDone,
    sheetNames: game.sheetNames,
    categories: VOTE_CATEGORIES,
  });

  socket.on('join-sheet', live(({ sheetId }) => {
    const sheet = game.sheets[sheetId];
    if (!sheet) return socket.emit('error', 'Unknown sheet');

    // Leave any previous sheet
    for (const name of game.sheetNames) {
      socket.leave(R.sheet(game, name));
      removeVoterFromSheet(game, name, socket.id);
    }

    socket.join(R.sheet(game, sheetId));
    const [t0, t1] = getTeamCounts(sheet);
    const team = t0 <= t1 ? 0 : 1;
    sheet.voterState.set(socket.id, { type: null, handle: null, line: null, team });
    socket.emit('sheet-joined', { ...publicSheet(game, sheetId), myTeam: team });
    broadcastVotes(game, sheetId);
  }));

  // Live vote — type/handle only; line uses vote-line
  socket.on('vote', live(({ sheetId, category, choice }) => {
    const sheet = game.sheets[sheetId];
    if (!sheet || sheet.phase !== 'voting') return;
    const cat = VOTE_CATEGORIES[category];
    if (!cat || cat.continuous || !cat.options.includes(choice)) return;

    const voterCurrent = sheet.voterState.get(socket.id);
    if (!voterCurrent) return; // hasn't joined this sheet properly
    if (voterCurrent.team !== throwingTeamOf(sheet)) return;

    touch(game);
    countBallot(voterCurrent);
    const oldChoice = voterCurrent[category];
    voterCurrent[category] = choice;
    applyVoterDelta(sheet, category, choice, oldChoice);

    socket.emit('vote-ack', { category, choice });
    broadcastVotes(game, sheetId);
  }));

  // Continuous line vote — position is float 0–1
  socket.on('vote-line', live(({ sheetId, position }) => {
    const sheet = game.sheets[sheetId];
    if (!sheet || sheet.phase !== 'voting') return;
    const pos = Math.min(1, Math.max(0, parseFloat(position)));
    if (isNaN(pos)) return;
    const voterCurrent = sheet.voterState.get(socket.id);
    if (!voterCurrent) return;
    if (voterCurrent.team !== throwingTeamOf(sheet)) return;

    touch(game);
    countBallot(voterCurrent);
    voterCurrent.line = pos;
    sheet.linePositions.set(socket.id, pos);
    socket.emit('vote-line-ack', { position: pos });
    broadcastLineUpdate(game, sheetId);
  }));

  socket.on('disconnect', () => {
    game.voterCount = Math.max(0, game.voterCount - 1);
    if (games.get(game.id) !== game) return;
    for (const sheetId of game.sheetNames) removeVoterFromSheet(game, sheetId, socket.id);
  });
});

// ─── Shutdown ──────────────────────────────────────────────────────────────────
// pm2 restart/stop sends SIGINT; games are in memory, so log them as ended by the
// restart and flush stats before exiting.

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const game of [...games.values()]) endGame(game, 'server restart');
  saveStatsNow();
  console.log(`${signal}: stats saved, exiting.`);
  io.close();
  setTimeout(() => process.exit(0), 300).unref();
}
process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// ─── Start ─────────────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT) || (USE_SSL ? 443 : 80);
server.listen(PORT, HOST, () => {
  console.log('\n=== Curling Vote ===');
  console.log(`Mode    : ${USE_SSL ? 'HTTPS' : 'HTTP'} on ${HOST}:${PORT}`);
  console.log(`Public  : ${PUBLIC_URL}`);
  console.log(`Limits  : ${MAX_GAMES} games, ${MAX_CREATES_PER_IP} new/IP/hour, idle ${Math.round(GAME_IDLE_MS / 60000)} min`);
  console.log(`Stats   : ${STATS_TOKEN ? `${PUBLIC_URL}/stats (${stats.totals.gamesCreated} games all-time)` : 'disabled (set STATS_TOKEN)'}`);
  console.log('====================\n');
});
