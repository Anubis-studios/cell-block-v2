// Cell Block V2 — authoritative unified server.
// One server for Web, Windows (PWA) and Android (Capacitor) clients.
// Accounts + saves persist in Neon Postgres when DATABASE_URL is set;
// without it the server runs in-memory (local dev only) and says so loudly.
import http from "node:http";
import crypto from "node:crypto";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT) || 8080;
const HOST = "0.0.0.0";
const HEARTBEAT_MS = 30_000;
const MAX_STATE_PER_SECOND = 30;
const MAX_NAME_LENGTH = 24;
const MAX_CHAT_LENGTH = 200;
const MAX_COORD = 10_000;
const SESSION_MS = 30 * 24 * 3600 * 1000;
const startedAt = Date.now();
let DB_MODE = process.env.DATABASE_URL ? "postgres" : "memory";
if (DB_MODE === "memory") {
  console.log("WARNING: DATABASE_URL not set — accounts are in-memory and will reset on restart");
}

// ---------------------------------------------------------------------------
// Store: in-memory state with write-through persistence to Postgres.
// Same code paths either way; persist*() are no-ops in memory mode.
// ---------------------------------------------------------------------------
const store = {
  accounts: new Map(),   // prisonerId -> account
  sessions: new Map(),   // tokenHash -> { prisonerId, expires }
  listings: new Map(),   // id -> listing
  bounties: new Map(),   // id -> bounty
  mail: [],              // {id,toId,fromId,fromName,subject,body,read,createdAt}
  notices: [],           // {id,who,text,createdAt}
  gangs: new Map(),      // nameLower -> gang
  audit: [],             // {id,actor,action,detail,createdAt}
  meta: { banner: "", news: "", events: [] },
  pool: null
};

async function initDb() {
  if (DB_MODE !== "postgres") return;
  const { default: pg } = await import("pg");
  const url = process.env.DATABASE_URL;
  const needsSsl = /sslmode=require|neon\.tech|render\.com/.test(url) || !/localhost|127\.0\.0\.1/.test(url);
  store.pool = new pg.Pool({
    connectionString: url,
    ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    max: 5
  });
  const q = (sql, params) => store.pool.query(sql, params);
  await q(`CREATE TABLE IF NOT EXISTS accounts (
    prisoner_id TEXT PRIMARY KEY, name TEXT NOT NULL, codeword_hash TEXT NOT NULL,
    salt TEXT NOT NULL, is_owner BOOLEAN NOT NULL DEFAULT FALSE,
    banned BOOLEAN NOT NULL DEFAULT FALSE, muted BOOLEAN NOT NULL DEFAULT FALSE,
    save JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_seen TIMESTAMPTZ)`);
  await q(`CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, prisoner_id TEXT NOT NULL, expires TIMESTAMPTZ NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS market_listings (
    id TEXT PRIMARY KEY, seller_id TEXT NOT NULL, item_id TEXT NOT NULL,
    item_name TEXT NOT NULL, price NUMERIC NOT NULL, status TEXT NOT NULL DEFAULT 'active',
    buyer_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS bounties (
    id TEXT PRIMARY KEY, target_id TEXT NOT NULL, placer_id TEXT NOT NULL,
    amount NUMERIC NOT NULL, status TEXT NOT NULL DEFAULT 'active',
    claimed_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS mail (
    id TEXT PRIMARY KEY, to_id TEXT NOT NULL, from_id TEXT, from_name TEXT,
    subject TEXT, body TEXT, is_read BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS notices (
    id TEXT PRIMARY KEY, who TEXT, body TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS gangs (
    name TEXT PRIMARY KEY, leader_id TEXT NOT NULL, members JSONB NOT NULL DEFAULT '[]'::jsonb,
    territory TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS audit_log (
    id BIGSERIAL PRIMARY KEY, actor TEXT, action TEXT, detail TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await q(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value JSONB NOT NULL)`);

  for (const r of (await q("SELECT * FROM accounts")).rows) {
    store.accounts.set(r.prisoner_id, {
      prisonerId: r.prisoner_id, name: r.name, codewordHash: r.codeword_hash, salt: r.salt,
      isOwner: r.is_owner, banned: r.banned, muted: r.muted, save: r.save || {},
      createdAt: r.created_at, lastSeen: r.last_seen
    });
  }
  for (const r of (await q("SELECT * FROM sessions WHERE expires > now()")).rows) {
    store.sessions.set(r.token_hash, { prisonerId: r.prisoner_id, expires: new Date(r.expires).getTime() });
  }
  for (const r of (await q("SELECT * FROM market_listings")).rows) {
    store.listings.set(r.id, { id: r.id, sellerId: r.seller_id, itemId: r.item_id, itemName: r.item_name,
      price: Number(r.price), status: r.status, buyerId: r.buyer_id, createdAt: r.created_at });
  }
  for (const r of (await q("SELECT * FROM bounties")).rows) {
    store.bounties.set(r.id, { id: r.id, targetId: r.target_id, placerId: r.placer_id,
      amount: Number(r.amount), status: r.status, claimedBy: r.claimed_by, createdAt: r.created_at });
  }
  store.mail = (await q("SELECT * FROM mail ORDER BY created_at DESC LIMIT 1000")).rows.map(r => ({
    id: r.id, toId: r.to_id, fromId: r.from_id, fromName: r.from_name, subject: r.subject,
    body: r.body, read: r.is_read, createdAt: r.created_at }));
  store.notices = (await q("SELECT * FROM notices ORDER BY created_at DESC LIMIT 200")).rows.map(r => ({
    id: r.id, who: r.who, text: r.body, createdAt: r.created_at }));
  for (const r of (await q("SELECT * FROM gangs")).rows) {
    store.gangs.set(r.name.toLowerCase(), { name: r.name, leaderId: r.leader_id,
      members: r.members || [], territory: r.territory || "" });
  }
  store.audit = (await q("SELECT * FROM audit_log ORDER BY id DESC LIMIT 500")).rows.map(r => ({
    id: Number(r.id), actor: r.actor, action: r.action, detail: r.detail, createdAt: r.created_at }));
  for (const r of (await q("SELECT * FROM meta")).rows) store.meta[r.key] = r.value;
  console.log(`Postgres connected: ${store.accounts.size} accounts loaded`);
}

const dbq = (sql, params) => store.pool
  ? store.pool.query(sql, params).catch(e => console.error("db error:", e.message))
  : Promise.resolve();

function persistAccount(a) {
  return dbq(`INSERT INTO accounts (prisoner_id,name,codeword_hash,salt,is_owner,banned,muted,save,last_seen)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
    ON CONFLICT (prisoner_id) DO UPDATE SET name=$2,codeword_hash=$3,salt=$4,is_owner=$5,
      banned=$6,muted=$7,save=$8,last_seen=now()`,
    [a.prisonerId, a.name, a.codewordHash, a.salt, a.isOwner, a.banned, a.muted, JSON.stringify(a.save)]);
}
function persistSession(hash, s) {
  return dbq("INSERT INTO sessions (token_hash,prisoner_id,expires) VALUES ($1,$2,$3) ON CONFLICT (token_hash) DO NOTHING",
    [hash, s.prisonerId, new Date(s.expires).toISOString()]);
}
function persistListing(l) {
  return dbq(`INSERT INTO market_listings (id,seller_id,item_id,item_name,price,status,buyer_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO UPDATE SET status=$6,buyer_id=$7`,
    [l.id, l.sellerId, l.itemId, l.itemName, l.price, l.status, l.buyerId || null]);
}
function persistBounty(b) {
  return dbq(`INSERT INTO bounties (id,target_id,placer_id,amount,status,claimed_by)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO UPDATE SET status=$5,claimed_by=$6`,
    [b.id, b.targetId, b.placerId, b.amount, b.status, b.claimedBy || null]);
}
function persistMail(m) {
  return dbq(`INSERT INTO mail (id,to_id,from_id,from_name,subject,body,is_read)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO UPDATE SET is_read=$7`,
    [m.id, m.toId, m.fromId, m.fromName, m.subject, m.body, !!m.read]);
}
function persistNotice(n) {
  return dbq("INSERT INTO notices (id,who,body) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING",
    [n.id, n.who, n.text]);
}
function persistGang(g) {
  return dbq(`INSERT INTO gangs (name,leader_id,members,territory) VALUES ($1,$2,$3,$4)
    ON CONFLICT (name) DO UPDATE SET leader_id=$2,members=$3,territory=$4`,
    [g.name, g.leaderId, JSON.stringify(g.members), g.territory || ""]);
}
function persistMeta(key) {
  return dbq("INSERT INTO meta (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2",
    [key, JSON.stringify(store.meta[key])]);
}
function audit(actor, action, detail) {
  const entry = { id: Date.now() + Math.random(), actor, action, detail: String(detail || "").slice(0, 300), createdAt: new Date().toISOString() };
  store.audit.unshift(entry);
  store.audit = store.audit.slice(0, 500);
  dbq("INSERT INTO audit_log (actor,action,detail) VALUES ($1,$2,$3)", [actor, action, entry.detail]);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const rooms = new Map();
const playerCount = () => { let t = 0; for (const r of rooms.values()) t += r.size; return t; };
const uid = (p) => p + "-" + crypto.randomBytes(6).toString("hex");
const todayKey = () => { const d = new Date(); return d.toISOString().slice(0, 10); };
function dayDiff(a, b) {
  const x = Date.parse(a + "T00:00:00Z"), y = Date.parse(b + "T00:00:00Z");
  return (isNaN(x) || isNaN(y)) ? 0 : Math.round((y - x) / 86400000);
}
function cleanText(v, max) {
  if (typeof v !== "string") return "";
  return v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function cleanId(v) { return typeof v === "string" ? v.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) : ""; }
function cleanCoord(v) { const n = Number(v); return Number.isFinite(n) ? Math.max(-MAX_COORD, Math.min(MAX_COORD, n)) : 0; }
function cleanColor(v) { return /^#[0-9a-fA-F]{6}$/.test(v || "") ? v : "#e8871e"; }
function cleanLevel(v) { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.max(1, Math.min(999, n)) : 1; }
const clampNum = (v, min, max, dflt) => {
  const n = Number(v); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : dflt;
};

function hashCodeword(codeword, salt) {
  return crypto.scryptSync(String(codeword), salt, 64).toString("hex");
}
function verifyCodeword(account, codeword) {
  const attempt = Buffer.from(hashCodeword(codeword, account.salt), "hex");
  const stored = Buffer.from(account.codewordHash, "hex");
  return attempt.length === stored.length && crypto.timingSafeEqual(attempt, stored);
}
const tokenHash = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");

const ITEM_CATALOG = {
  noodles: "Noodle Pack", soap: "Soap Bar", book: "Library Book",
  coffee: "Coffee Tin", poster: "Cell Poster"
};

function defaultSave(name) {
  return {
    name: name || "", color: "#e8871e", level: 1, xp: 0, cash: 25, bank: 0,
    hp: 100, energy: 100, heat: 0, favours: 0, respected: false, comfort: 0,
    wins: 0, losses: 0, jobsDone: 0, crimesDone: 0, inventory: {}, notices: [],
    startDate: todayKey(), lastInterestDate: todayKey(), x: 6.5, y: 6.5,
    appearance: null, appearancePresets: [], gang: "",
    cell: { name: "My Cell", knockThrough: false, furniture: [], presets: [] }
  };
}

// Server-side save sanity: whitelist + clamps. Rejects absurd values by clamping.
function sanitizeSave(raw, fallbackName) {
  const base = defaultSave(fallbackName);
  if (!raw || typeof raw !== "object") return base;
  if (JSON.stringify(raw).length > 60000) return null;
  const s = { ...base };
  s.name = cleanText(raw.name, MAX_NAME_LENGTH) || base.name;
  s.color = cleanColor(raw.color);
  s.level = cleanLevel(raw.level);
  s.xp = clampNum(raw.xp, 0, 100000, 0);
  s.cash = Math.round(clampNum(raw.cash, 0, 1000000, 25) * 100) / 100;
  s.bank = Math.round(clampNum(raw.bank, 0, 10000000, 0) * 100) / 100;
  s.hp = clampNum(raw.hp, 0, 100, 100);
  s.energy = clampNum(raw.energy, 0, 100, 100);
  s.heat = clampNum(raw.heat, 0, 100, 0);
  s.favours = Math.floor(clampNum(raw.favours, 0, 9999, 0));
  s.respected = !!raw.respected;
  s.comfort = Math.floor(clampNum(raw.comfort, 0, 99, 0));
  s.wins = Math.floor(clampNum(raw.wins, 0, 99999, 0));
  s.losses = Math.floor(clampNum(raw.losses, 0, 99999, 0));
  s.jobsDone = Math.floor(clampNum(raw.jobsDone, 0, 99999, 0));
  s.crimesDone = Math.floor(clampNum(raw.crimesDone, 0, 99999, 0));
  s.inventory = {};
  if (raw.inventory && typeof raw.inventory === "object") {
    for (const [k, v] of Object.entries(raw.inventory).slice(0, 40)) {
      const id = cleanId(k); const n = Math.floor(clampNum(v, 0, 999, 0));
      if (id && n > 0) s.inventory[id] = n;
    }
  }
  s.notices = Array.isArray(raw.notices) ? raw.notices.slice(-30).map(n => ({
    who: cleanText(n && n.who, 24), text: cleanText(n && n.text, 200) })) : [];
  s.startDate = /^\d{4}-\d{2}-\d{2}$/.test(raw.startDate || "") ? raw.startDate : base.startDate;
  s.lastInterestDate = /^\d{4}-\d{2}-\d{2}$/.test(raw.lastInterestDate || "") ? raw.lastInterestDate : todayKey();
  s.x = cleanCoord(raw.x); s.y = cleanCoord(raw.y);
  s.appearance = sanitizeAppearance(raw.appearance);
  s.appearancePresets = Array.isArray(raw.appearancePresets)
    ? raw.appearancePresets.slice(0, 10).map(sanitizeAppearance) : [];
  s.gang = cleanText(raw.gang, 32);
  s.cell = sanitizeCell(raw.cell);
  return s;
}
function sanitizeAppearance(a) {
  if (!a || typeof a !== "object") return null;
  const pick = (v, list, d) => list.includes(v) ? v : d;
  return {
    skin: cleanColor(a.skin) === "#e8871e" && a.skin !== "#e8871e" ? "#e8b98d" : (a.skin || "#e8b98d"),
    hairStyle: pick(a.hairStyle, ["short","mohawk","long","bald","cap","spiky"], "short"),
    hairColor: cleanColor(a.hairColor || "#2b2b2b"),
    facialHair: pick(a.facialHair, ["none","beard","moustache","goatee"], "none"),
    eyes: pick(a.eyes, ["normal","shades","patch","scar"], "normal"),
    top: pick(a.top, ["tee","vest","hoodie","shirt","jumpsuit"], "tee"),
    topColor: cleanColor(a.topColor || "#e8871e"),
    trousers: pick(a.trousers, ["jeans","shorts","tracksuit","orange"], "jeans"),
    shoes: pick(a.shoes, ["trainers","boots","sandals"], "trainers"),
    tattoo: pick(a.tattoo, ["none","arm","neck","face"], "none"),
    accessory: pick(a.accessory, ["none","chain","watch","earring","glasses"], "none"),
    build: clampNum(a.build, 0.7, 1.4, 1),
    height: clampNum(a.height, 0.85, 1.15, 1)
  };
}
function sanitizeCell(c) {
  const base = { name: "My Cell", knockThrough: false, furniture: [], presets: [] };
  if (!c || typeof c !== "object") return base;
  const max = c.knockThrough ? 4 : 3;
  const cleanFurniture = (list) => Array.isArray(list) ? list.slice(0, 16).map(f => ({
    id: cleanId(f && f.id) || uid("f"), type: cleanId(f && f.type) || "plant",
    x: Math.floor(clampNum(f && f.x, 0, max - 1, 0)), y: Math.floor(clampNum(f && f.y, 0, max - 1, 0))
  })) : [];
  return {
    name: cleanText(c.name, 32) || "My Cell",
    knockThrough: !!c.knockThrough,
    furniture: cleanFurniture(c.furniture),
    presets: Array.isArray(c.presets) ? c.presets.slice(0, 5).map(p => ({
      name: cleanText(p && p.name, 24) || "Preset", furniture: cleanFurniture(p && p.furniture) })) : []
  };
}

// Calendar-day interest, server-side: 3%/day, 6% Respected, once per day.
function applyInterest(account) {
  const s = account.save;
  const days = dayDiff(s.lastInterestDate || todayKey(), todayKey());
  if (days <= 0) return 0;
  let gained = 0;
  if (s.bank > 0) {
    const rate = s.respected ? 0.06 : 0.03;
    const before = s.bank;
    s.bank = Math.round(s.bank * Math.pow(1 + rate, days) * 100) / 100;
    gained = Math.round((s.bank - before) * 100) / 100;
  }
  s.lastInterestDate = todayKey();
  return gained;
}

function publicState(playerId, raw) {
  return {
    playerId, prisonerId: cleanId(raw.prisonerId) || "",
    x: cleanCoord(raw.x), y: cleanCoord(raw.y),
    dir: cleanText(raw.dir, 8) || "down",
    name: cleanText(raw.name, MAX_NAME_LENGTH) || "Inmate",
    color: cleanColor(raw.color), level: cleanLevel(raw.level),
    appearance: sanitizeAppearance(raw.appearance)
  };
}
function send(ws, message) { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message)); }
function result(ws, action, ok, message, data) {
  send(ws, { type: "result", action, ok, message: message || "", data: data || null });
}
function broadcast(room, message, exceptPlayerId = null) {
  const data = JSON.stringify(message);
  for (const [playerId, entry] of room) {
    if (playerId === exceptPlayerId) continue;
    if (entry.ws.readyState === entry.ws.OPEN) entry.ws.send(data);
  }
}
function broadcastAll(message) {
  const data = JSON.stringify(message);
  for (const ws of wss.clients) if (ws.readyState === ws.OPEN) ws.send(data);
}
function leaveRoom(ws) {
  const { roomId, playerId } = ws.session || {};
  if (!roomId || !playerId) return;
  const room = rooms.get(roomId);
  if (room && room.get(playerId)?.ws === ws) {
    room.delete(playerId);
    broadcast(room, { type: "player_left", playerId });
    if (room.size === 0) rooms.delete(roomId);
  }
  ws.session = null;
}
function findAccount(ref) {
  return findAccounts(ref)[0] || null;
}
// All accounts matching a Prisoner ID (exact, case-insensitive) OR inmate
// name (case-insensitive). Login tries each candidate's codeword hash so
// legacy duplicate names still work; new duplicates are rejected at register.
function findAccounts(ref) {
  if (!ref) return [];
  const key = String(ref).trim();
  if (!key) return [];
  const upper = key.toUpperCase(), lower = key.toLowerCase();
  const byId = [], byName = [];
  for (const a of store.accounts.values()) {
    if (a.prisonerId.toUpperCase() === upper) byId.push(a);
    else if (a.name.toLowerCase() === lower) byName.push(a);
  }
  // Legacy duplicate names (registered before duplicate-blocking): if several
  // name matches also share the codeword, login must land on the Owner
  // account, then the earliest created. Exact ID matches still come first.
  const createdMs = (a) => {
    const t = a.createdAt instanceof Date ? a.createdAt.getTime() : Date.parse(a.createdAt);
    return Number.isFinite(t) ? t : 0;
  };
  byName.sort((a, b) =>
    (Number(b.isOwner) - Number(a.isOwner)) || (createdMs(a) - createdMs(b)));
  return byId.concat(byName);
}
function ownerAccount() {
  for (const a of store.accounts.values()) if (a.isOwner) return a;
  return null;
}
function addMail(toId, fromId, fromName, subject, body) {
  const m = { id: uid("mail"), toId, fromId: fromId || "", fromName: cleanText(fromName, 24) || "System",
    subject: cleanText(subject, 80), body: cleanText(body, 1000), read: false, createdAt: new Date().toISOString() };
  store.mail.unshift(m);
  persistMail(m);
  for (const ws of wss.clients) {
    if (ws.auth && ws.auth.prisonerId === toId) send(ws, { type: "mail_new", mail: m });
  }
  return m;
}
function issueSession(account) {
  const token = crypto.randomBytes(32).toString("hex");
  const session = { prisonerId: account.prisonerId, expires: Date.now() + SESSION_MS };
  store.sessions.set(tokenHash(token), session);
  persistSession(tokenHash(token), session);
  return token;
}
function authOk(ws, account, token, interestGained) {
  ws.auth = { prisonerId: account.prisonerId };
  account.lastSeen = new Date().toISOString();
  persistAccount(account);
  send(ws, {
    type: "auth_ok", prisonerId: account.prisonerId, name: account.name,
    isOwner: account.isOwner, token: token || null, save: account.save,
    interestGained: interestGained || 0,
    meta: store.meta,
    unreadMail: store.mail.filter(m => m.toId === account.prisonerId && !m.read).length
  });
}

// ---------------------------------------------------------------------------
// HTTP health routes
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(req.method === "HEAD" ? undefined : "Game server online");
    return;
  }
  if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    const body = JSON.stringify({
      ok: true, db: DB_MODE, players: playerCount(), rooms: rooms.size,
      accounts: store.accounts.size,
      uptime: Math.floor((Date.now() - startedAt) / 1000)
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
});

const wss = new WebSocketServer({ server, maxPayload: 128 * 1024 });

// ---------------------------------------------------------------------------
// Message handlers
// ---------------------------------------------------------------------------
function requireAuth(ws, msg) {
  if (ws.auth && store.accounts.has(ws.auth.prisonerId)) return store.accounts.get(ws.auth.prisonerId);
  if (msg && msg.token) {
    const s = store.sessions.get(tokenHash(msg.token));
    if (s && s.expires > Date.now() && store.accounts.has(s.prisonerId)) {
      ws.auth = { prisonerId: s.prisonerId };
      return store.accounts.get(s.prisonerId);
    }
  }
  return null;
}

function handleRegister(ws, msg) {
  const name = cleanText(msg.name, MAX_NAME_LENGTH);
  const codeword = String(msg.codeword || "");
  if (!name) return result(ws, "register", false, "Pick an inmate name.");
  if (codeword.length < 4) return result(ws, "register", false, "Codeword needs at least 4 characters.");
  // Inmate names are login identifiers too, so keep them unique
  // (case-insensitive). Existing accounts are unaffected.
  for (const a of store.accounts.values()) {
    if (a.name.toLowerCase() === name.toLowerCase()) {
      return result(ws, "register", false, "That inmate name is taken — pick another, or log in with it if it's yours.");
    }
  }
  let prisonerId = cleanId(msg.prisonerId).toUpperCase();
  if (prisonerId && store.accounts.has(prisonerId)) {
    return result(ws, "register", false, "That Prisoner ID is taken.");
  }
  if (!prisonerId) {
    do { prisonerId = "CB-" + crypto.randomBytes(3).toString("hex").toUpperCase(); }
    while (store.accounts.has(prisonerId));
  }
  const salt = crypto.randomBytes(16).toString("hex");
  const isOwner = store.accounts.size === 0; // first registered account owns the prison
  const save = sanitizeSave(msg.initialSave, name) || defaultSave(name);
  save.name = name;
  const account = {
    prisonerId, name, salt, codewordHash: hashCodeword(codeword, salt),
    isOwner, banned: false, muted: false, save,
    createdAt: new Date().toISOString(), lastSeen: new Date().toISOString()
  };
  store.accounts.set(prisonerId, account);
  persistAccount(account);
  audit(prisonerId, "register", isOwner ? "registered as OWNER" : "registered");
  console.log(`register ${prisonerId} owner=${isOwner} accounts=${store.accounts.size}`);
  authOk(ws, account, issueSession(account), applyInterest(account));
}

function handleLogin(ws, msg) {
  // Accept Prisoner ID or inmate name (case-insensitive, trimmed).
  const ref = msg.login || msg.prisonerId || msg.name || "";
  const candidates = findAccounts(ref);
  const account = candidates.find(a => verifyCodeword(a, String(msg.codeword || "")));
  if (!account) {
    // Generic error: don't leak whether the ID/name exists.
    return result(ws, "login", false, "Prisoner ID, inmate name or codeword not recognised.");
  }
  if (account.banned) return result(ws, "login", false, "This account is banned. Contact the owner.");
  const gained = applyInterest(account);
  authOk(ws, account, issueSession(account), gained);
}

// Logout invalidates the session token server-side (memory + DB), so the
// same token can never token-restore again — on this or any other device.
function handleLogout(ws, msg) {
  const token = String(msg.token || "");
  let prisonerId = ws.auth ? ws.auth.prisonerId : null;
  if (token) {
    const hash = tokenHash(token);
    const sess = store.sessions.get(hash);
    if (sess) prisonerId = sess.prisonerId;
    store.sessions.delete(hash);
    dbq("DELETE FROM sessions WHERE token_hash=$1", [hash]);
  }
  ws.auth = null;
  if (prisonerId) audit(prisonerId, "logout", "session token invalidated");
  return result(ws, "logout", true, "Logged out.");
}

function handleAuthToken(ws, msg) {
  const s = store.sessions.get(tokenHash(msg.token || ""));
  if (!s || s.expires <= Date.now()) return result(ws, "auth_token", false, "Session expired — log in again.");
  const account = store.accounts.get(s.prisonerId);
  if (!account) return result(ws, "auth_token", false, "Account no longer exists.");
  if (account.banned) return result(ws, "auth_token", false, "This account is banned.");
  authOk(ws, account, null, applyInterest(account));
}

// Change codeword from an authenticated session, so a logged-in player who
// has forgotten their codeword is never locked out. The session token is the
// credential: it must be present, valid, and belong to this account.
function handleChangeCodeword(ws, msg, account) {
  const s = store.sessions.get(tokenHash(msg.token || ""));
  if (!s || s.expires <= Date.now() || s.prisonerId !== account.prisonerId) {
    return result(ws, "change_codeword", false, "Session expired — log in again before changing your codeword.");
  }
  const newCodeword = String(msg.newCodeword || "");
  if (newCodeword.length < 4) {
    return result(ws, "change_codeword", false, "New codeword needs at least 4 characters.");
  }
  account.salt = crypto.randomBytes(16).toString("hex");
  account.codewordHash = hashCodeword(newCodeword, account.salt);
  persistAccount(account);
  // Revoke every other session for this account; keep the current one alive.
  const keep = tokenHash(msg.token);
  for (const [hash, sess] of store.sessions) {
    if (sess.prisonerId === account.prisonerId && hash !== keep) store.sessions.delete(hash);
  }
  dbq("DELETE FROM sessions WHERE prisoner_id=$1 AND token_hash<>$2", [account.prisonerId, keep]);
  audit(account.prisonerId, "change_codeword", "codeword changed from authenticated session");
  return result(ws, "change_codeword", true, "Codeword changed. Use the new codeword next time you log in.");
}

function handleSave(ws, msg) {
  const account = requireAuth(ws, msg);
  if (!account) return result(ws, "save", false, "Log in to sync your save.");
  const clean = sanitizeSave(msg.save, account.name);
  if (!clean) return result(ws, "save", false, "Save too large or invalid.");
  // Server owns cash movements from economy actions; a client save may not
  // invent money beyond a generous gameplay allowance since last sync.
  const prev = account.save;
  clean.cash = Math.min(clean.cash, (prev.cash || 0) + 5000);
  clean.bank = Math.min(clean.bank, (prev.bank || 0) + 5000);
  clean.name = account.name;
  account.save = clean;
  const gained = applyInterest(account);
  persistAccount(account);
  send(ws, { type: "save_ack", save: account.save, interestGained: gained });
}

function marketData(forId) {
  const all = [...store.listings.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return {
    listings: all.filter(l => l.status === "active").slice(0, 100),
    myPosts: all.filter(l => l.sellerId === forId && l.status === "active"),
    mySales: all.filter(l => l.sellerId === forId && l.status === "sold").slice(0, 50)
  };
}
function handleMarket(ws, msg, account) {
  if (msg.type === "get_market") return send(ws, { type: "market", ...marketData(account.prisonerId) });
  if (msg.type === "market_list") {
    const itemId = cleanId(msg.itemId);
    const price = Math.round(clampNum(msg.price, 1, 100000, 0));
    if (!ITEM_CATALOG[itemId] || price <= 0) return result(ws, "market_list", false, "Pick an item and a price.");
    if ((account.save.inventory[itemId] || 0) < 1) return result(ws, "market_list", false, "You don't own that item.");
    account.save.inventory[itemId] -= 1;
    if (account.save.inventory[itemId] <= 0) delete account.save.inventory[itemId];
    const listing = { id: uid("lst"), sellerId: account.prisonerId, sellerName: account.name,
      itemId, itemName: ITEM_CATALOG[itemId], price, status: "active", buyerId: null,
      createdAt: new Date().toISOString() };
    store.listings.set(listing.id, listing);
    persistListing(listing); persistAccount(account);
    send(ws, { type: "market", ...marketData(account.prisonerId), save: account.save });
    return result(ws, "market_list", true, "Listed " + listing.itemName + " for $" + price + ".");
  }
  if (msg.type === "market_cancel") {
    const l = store.listings.get(cleanId(msg.listingId));
    if (!l || l.status !== "active" || l.sellerId !== account.prisonerId) {
      return result(ws, "market_cancel", false, "Listing not found or not yours.");
    }
    l.status = "cancelled";
    account.save.inventory[l.itemId] = (account.save.inventory[l.itemId] || 0) + 1;
    persistListing(l); persistAccount(account);
    send(ws, { type: "market", ...marketData(account.prisonerId), save: account.save });
    return result(ws, "market_cancel", true, "Listing cancelled, item returned.");
  }
  if (msg.type === "market_buy") {
    const l = store.listings.get(cleanId(msg.listingId));
    if (!l || l.status !== "active") return result(ws, "market_buy", false, "That listing is gone.");
    if (l.sellerId === account.prisonerId) return result(ws, "market_buy", false, "That's your own listing.");
    if (account.save.cash < l.price) return result(ws, "market_buy", false, "Not enough cash.");
    const seller = store.accounts.get(l.sellerId);
    account.save.cash = Math.round((account.save.cash - l.price) * 100) / 100;
    account.save.inventory[l.itemId] = (account.save.inventory[l.itemId] || 0) + 1;
    l.status = "sold"; l.buyerId = account.prisonerId;
    if (seller) {
      seller.save.cash = Math.round((seller.save.cash + l.price) * 100) / 100;
      persistAccount(seller);
      addMail(seller.prisonerId, account.prisonerId, account.name, "Market sale",
        account.name + " bought your " + l.itemName + " for $" + l.price + ".");
    }
    persistListing(l); persistAccount(account);
    send(ws, { type: "market", ...marketData(account.prisonerId), save: account.save });
    return result(ws, "market_buy", true, "Bought " + l.itemName + " for $" + l.price + ".");
  }
}

function handleBounty(ws, msg, account) {
  const list = () => [...store.bounties.values()]
    .filter(b => b.status === "active")
    .map(b => ({ ...b, targetName: (store.accounts.get(b.targetId) || {}).name || b.targetId }));
  if (msg.type === "get_bounties") return send(ws, { type: "bounties", bounties: list() });
  if (msg.type === "bounty_place") {
    const target = findAccount(msg.target);
    const amount = Math.round(clampNum(msg.amount, 1, 100000, 0));
    if (!target) return result(ws, "bounty_place", false, "No inmate with that ID/name.");
    if (target.prisonerId === account.prisonerId) return result(ws, "bounty_place", false, "Can't put a bounty on yourself.");
    if (amount <= 0 || account.save.cash < amount) return result(ws, "bounty_place", false, "Not enough cash for that bounty.");
    account.save.cash -= amount;
    const b = { id: uid("bty"), targetId: target.prisonerId, placerId: account.prisonerId,
      amount, status: "active", claimedBy: null, createdAt: new Date().toISOString() };
    store.bounties.set(b.id, b);
    persistBounty(b); persistAccount(account);
    broadcastAll({ type: "bounties", bounties: list() });
    send(ws, { type: "save_ack", save: account.save });
    return result(ws, "bounty_place", true, "$" + amount + " bounty placed on " + target.name + ".");
  }
  if (msg.type === "bounty_claim") {
    const b = store.bounties.get(cleanId(msg.bountyId));
    if (!b || b.status !== "active") return result(ws, "bounty_claim", false, "Bounty already claimed or gone.");
    if (b.targetId === account.prisonerId) return result(ws, "bounty_claim", false, "You can't claim your own bounty.");
    b.status = "claimed"; b.claimedBy = account.prisonerId;
    account.save.cash += b.amount;
    persistBounty(b); persistAccount(account);
    broadcastAll({ type: "bounties", bounties: list() });
    send(ws, { type: "save_ack", save: account.save });
    return result(ws, "bounty_claim", true, "Bounty claimed: +$" + b.amount + ".");
  }
}

function handleSocial(ws, msg, account) {
  if (msg.type === "transfer") {
    const target = findAccount(msg.target);
    const amount = Math.round(clampNum(msg.amount, 1, 100000, 0));
    if (!target) return result(ws, "transfer", false, "No inmate with that ID/name.");
    if (target.prisonerId === account.prisonerId) return result(ws, "transfer", false, "That's you.");
    if (amount <= 0 || account.save.cash < amount) return result(ws, "transfer", false, "Not enough cash.");
    account.save.cash -= amount;
    target.save.cash += amount;
    persistAccount(account); persistAccount(target);
    addMail(target.prisonerId, account.prisonerId, account.name, "Cash received",
      account.name + " sent you $" + amount + (msg.note ? ": " + cleanText(msg.note, 120) : "."));
    send(ws, { type: "save_ack", save: account.save });
    return result(ws, "transfer", true, "Sent $" + amount + " to " + target.name + ".");
  }
  if (msg.type === "get_mail") {
    return send(ws, { type: "mail", mail: store.mail.filter(m => m.toId === account.prisonerId).slice(0, 100) });
  }
  if (msg.type === "mail_send") {
    const target = msg.toOwner ? ownerAccount() : findAccount(msg.target);
    if (!target) return result(ws, "mail_send", false, "No inmate with that ID/name.");
    addMail(target.prisonerId, account.prisonerId, account.name, msg.subject || "Message", msg.body || "");
    return result(ws, "mail_send", true, "Mail sent to " + target.name + ".");
  }
  if (msg.type === "mail_read") {
    const m = store.mail.find(x => x.id === cleanId(msg.mailId) && x.toId === account.prisonerId);
    if (m) { m.read = true; persistMail(m); }
    return send(ws, { type: "mail", mail: store.mail.filter(x => x.toId === account.prisonerId).slice(0, 100) });
  }
  if (msg.type === "get_notices") return send(ws, { type: "notices", notices: store.notices.slice(0, 50) });
  if (msg.type === "notice_post") {
    const text = cleanText(msg.text, 200);
    if (!text) return result(ws, "notice_post", false, "Write something first.");
    if (account.muted) return result(ws, "notice_post", false, "You are muted.");
    const n = { id: uid("note"), who: account.name, text, createdAt: new Date().toISOString() };
    store.notices.unshift(n); store.notices = store.notices.slice(0, 200);
    persistNotice(n);
    broadcastAll({ type: "notices", notices: store.notices.slice(0, 50) });
    return result(ws, "notice_post", true, "Note pinned.");
  }
  if (msg.type === "get_gangs") {
    return send(ws, { type: "gangs", gangs: [...store.gangs.values()] });
  }
  if (msg.type === "gang_create") {
    const name = cleanText(msg.name, 32);
    if (!name) return result(ws, "gang_create", false, "Name your gang.");
    if (store.gangs.has(name.toLowerCase())) return result(ws, "gang_create", false, "That gang exists — join it instead.");
    const gang = { name, leaderId: account.prisonerId, members: [account.prisonerId], territory: "" };
    store.gangs.set(name.toLowerCase(), gang);
    account.save.gang = name;
    persistGang(gang); persistAccount(account);
    broadcastAll({ type: "gangs", gangs: [...store.gangs.values()] });
    send(ws, { type: "save_ack", save: account.save });
    return result(ws, "gang_create", true, "Gang founded: " + name);
  }
  if (msg.type === "gang_join") {
    const gang = store.gangs.get(cleanText(msg.name, 32).toLowerCase());
    if (!gang) return result(ws, "gang_join", false, "No gang with that name.");
    if (!gang.members.includes(account.prisonerId)) gang.members.push(account.prisonerId);
    account.save.gang = gang.name;
    persistGang(gang); persistAccount(account);
    broadcastAll({ type: "gangs", gangs: [...store.gangs.values()] });
    send(ws, { type: "save_ack", save: account.save });
    return result(ws, "gang_join", true, "You joined " + gang.name + ".");
  }
  if (msg.type === "gang_claim") {
    const gang = [...store.gangs.values()].find(g => g.members.includes(account.prisonerId));
    if (!gang) return result(ws, "gang_claim", false, "Join a gang first.");
    gang.territory = cleanText(msg.territory, 32) || "The Yard";
    persistGang(gang);
    broadcastAll({ type: "gangs", gangs: [...store.gangs.values()] });
    return result(ws, "gang_claim", true, gang.name + " now claims " + gang.territory + ".");
  }
  if (msg.type === "get_roster") {
    const onlineIds = new Set();
    for (const ws2 of wss.clients) if (ws2.auth) onlineIds.add(ws2.auth.prisonerId);
    const roster = [...store.accounts.values()].map(a => ({
      prisonerId: a.prisonerId, name: a.name, level: a.save.level || 1,
      cash: a.save.cash || 0, bank: a.save.bank || 0, wins: a.save.wins || 0,
      gang: a.save.gang || "", respected: !!a.save.respected,
      isOwner: a.isOwner, online: onlineIds.has(a.prisonerId)
    })).sort((x, y) => (y.level - x.level) || (y.cash + y.bank) - (x.cash + x.bank));
    return send(ws, { type: "roster", roster: roster.slice(0, 200) });
  }
  if (msg.type === "get_meta") return send(ws, { type: "meta", meta: store.meta });
}

function handleOwner(ws, msg, account) {
  if (!account.isOwner) return result(ws, "owner", false, "Owner Panel is for the prison owner only.");
  const action = cleanText(msg.action, 32);
  const target = msg.target ? findAccount(msg.target) : null;
  const needTarget = ["ban","unban","mute","unmute","reset_codeword","delete","set_stats","gift","confiscate","grant_item"];
  if (needTarget.includes(action) && !target) return result(ws, "owner", false, "No inmate with that ID/name.");
  if (action === "get_audit") return send(ws, { type: "audit", audit: store.audit.slice(0, 100) });
  if (action === "get_accounts") {
    return send(ws, { type: "owner_accounts", accounts: [...store.accounts.values()].map(a => ({
      prisonerId: a.prisonerId, name: a.name, level: a.save.level, cash: a.save.cash,
      bank: a.save.bank, banned: a.banned, muted: a.muted, isOwner: a.isOwner })) });
  }
  switch (action) {
    case "ban": target.banned = true; break;
    case "unban": target.banned = false; break;
    case "mute": target.muted = true; break;
    case "unmute": target.muted = false; break;
    case "reset_codeword": {
      const cw = String(msg.codeword || "");
      if (cw.length < 4) return result(ws, "owner", false, "New codeword needs 4+ characters.");
      target.salt = crypto.randomBytes(16).toString("hex");
      target.codewordHash = hashCodeword(cw, target.salt);
      break;
    }
    case "delete": {
      if (target.isOwner) return result(ws, "owner", false, "Can't delete the owner account.");
      store.accounts.delete(target.prisonerId);
      dbq("DELETE FROM accounts WHERE prisoner_id=$1", [target.prisonerId]);
      audit(account.prisonerId, "delete", target.prisonerId);
      return result(ws, "owner", true, "Deleted " + target.prisonerId + ".");
    }
    case "set_stats": {
      if (msg.level !== undefined) target.save.level = cleanLevel(msg.level);
      if (msg.cash !== undefined) target.save.cash = clampNum(msg.cash, 0, 1000000, target.save.cash);
      if (msg.favours !== undefined) target.save.favours = Math.floor(clampNum(msg.favours, 0, 9999, 0));
      if (msg.respected !== undefined) target.save.respected = !!msg.respected;
      break;
    }
    case "gift": {
      const amt = Math.round(clampNum(msg.amount, 0, 100000, 0));
      target.save.cash += amt;
      addMail(target.prisonerId, account.prisonerId, "The Owner", "Gift", "The owner gifted you $" + amt + ".");
      break;
    }
    case "confiscate": {
      const amt = Math.min(target.save.cash, Math.round(clampNum(msg.amount, 0, 100000, 0)));
      target.save.cash -= amt;
      break;
    }
    case "grant_item": {
      const itemId = cleanId(msg.itemId);
      if (!ITEM_CATALOG[itemId]) return result(ws, "owner", false, "Unknown item.");
      target.save.inventory[itemId] = (target.save.inventory[itemId] || 0) + 1;
      break;
    }
    case "set_banner":
      store.meta.banner = cleanText(msg.text, 200); persistMeta("banner");
      broadcastAll({ type: "meta", meta: store.meta }); break;
    case "set_news":
      store.meta.news = cleanText(msg.text, 500); persistMeta("news");
      broadcastAll({ type: "meta", meta: store.meta }); break;
    case "trigger_event": {
      const ev = { id: uid("ev"), text: cleanText(msg.text, 200) || "Something is happening in the block!",
        createdAt: new Date().toISOString() };
      store.meta.events = [ev, ...(store.meta.events || [])].slice(0, 20);
      persistMeta("events");
      broadcastAll({ type: "meta", meta: store.meta });
      broadcastAll({ type: "chat", playerId: "system", name: "EVENT", text: ev.text });
      break;
    }
    case "mail_all": {
      let n = 0;
      for (const a of store.accounts.values()) {
        addMail(a.prisonerId, account.prisonerId, "The Owner", msg.subject || "Announcement", msg.body || "");
        n++;
      }
      audit(account.prisonerId, "mail_all", n + " recipients");
      return result(ws, "owner", true, "Mailed " + n + " inmates.");
    }
    case "gang_delete": {
      const key = cleanText(msg.name, 32).toLowerCase();
      if (!store.gangs.has(key)) return result(ws, "owner", false, "No such gang.");
      const gang = store.gangs.get(key);
      store.gangs.delete(key);
      dbq("DELETE FROM gangs WHERE name=$1", [gang.name]);
      broadcastAll({ type: "gangs", gangs: [...store.gangs.values()] });
      break;
    }
    default:
      return result(ws, "owner", false, "Unknown owner action.");
  }
  if (target) persistAccount(target);
  audit(account.prisonerId, action, target ? target.prisonerId : cleanText(msg.text || msg.name, 80));
  return result(ws, "owner", true, "Done: " + action + (target ? " on " + target.name : "") + ".");
}

// ---------------------------------------------------------------------------
// Connection handling (presence backwards-compatible + accounts/economy)
// ---------------------------------------------------------------------------
const AUTHED_TYPES = new Set([
  "save", "change_codeword", "get_market", "market_list", "market_cancel", "market_buy",
  "get_bounties", "bounty_place", "bounty_claim", "transfer",
  "get_mail", "mail_send", "mail_read", "get_notices", "notice_post",
  "get_gangs", "gang_create", "gang_join", "gang_claim",
  "get_roster", "get_meta", "owner"
]);

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.session = null;
  ws.auth = null;
  ws.stateWindowStart = Date.now();
  ws.stateCount = 0;
  ws.on("pong", () => { ws.isAlive = true; });

  ws.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (!msg || typeof msg.type !== "string") return;

    try {
      if (msg.type === "register") return handleRegister(ws, msg);
      if (msg.type === "login") return handleLogin(ws, msg);
      if (msg.type === "auth_token") return handleAuthToken(ws, msg);
      if (msg.type === "logout") return handleLogout(ws, msg);

      if (AUTHED_TYPES.has(msg.type)) {
        const account = requireAuth(ws, msg);
        if (!account) return result(ws, msg.type, false, "Log in first (Account panel).");
        if (account.banned) return result(ws, msg.type, false, "This account is banned.");
        if (msg.type === "save") return handleSave(ws, msg);
        if (msg.type === "change_codeword") return handleChangeCodeword(ws, msg, account);
        if (msg.type.startsWith("market") || msg.type === "get_market") return handleMarket(ws, msg, account);
        if (msg.type.startsWith("bounty") || msg.type === "get_bounties") return handleBounty(ws, msg, account);
        if (msg.type === "owner") return handleOwner(ws, msg, account);
        return handleSocial(ws, msg, account);
      }

      if (msg.type === "join") {
        const roomId = cleanId(msg.roomId) || "global";
        const playerId = cleanId(msg.playerId);
        if (!playerId) return;
        leaveRoom(ws);
        let room = rooms.get(roomId);
        if (!room) { room = new Map(); rooms.set(roomId, room); }
        const existing = room.get(playerId);
        if (existing && existing.ws !== ws) { existing.ws.session = null; existing.ws.terminate(); }
        const state = publicState(playerId, msg);
        room.set(playerId, { ws, state });
        ws.session = { roomId, playerId };
        const others = [];
        for (const [id, entry] of room) if (id !== playerId) others.push(entry.state);
        send(ws, { type: "welcome", playerId, players: others, meta: store.meta });
        broadcast(room, { type: "player_joined", ...state }, playerId);
        console.log(`join room=${roomId} player=${playerId} players=${playerCount()}`);
        return;
      }

      if (!ws.session) return;
      const { roomId, playerId } = ws.session;
      const room = rooms.get(roomId);
      if (!room) return;

      if (msg.type === "state") {
        const now = Date.now();
        if (now - ws.stateWindowStart >= 1000) { ws.stateWindowStart = now; ws.stateCount = 0; }
        ws.stateCount += 1;
        if (ws.stateCount > MAX_STATE_PER_SECOND) return;
        const entry = room.get(playerId);
        if (!entry) return;
        entry.state = publicState(playerId, { ...entry.state, ...msg });
        broadcast(room, { type: "state", ...entry.state }, playerId);
        return;
      }
      if (msg.type === "chat") {
        const account = ws.auth ? store.accounts.get(ws.auth.prisonerId) : null;
        if (account && account.muted) return result(ws, "chat", false, "You are muted.");
        if (account && account.banned) return;
        const text = cleanText(msg.text, MAX_CHAT_LENGTH);
        if (!text) return;
        const entry = room.get(playerId);
        const name = account ? account.name : (entry ? entry.state.name : "Inmate");
        broadcast(room, { type: "chat", playerId, name, text });
        return;
      }
      if (msg.type === "leave") leaveRoom(ws);
    } catch (e) {
      console.error("message error:", e.message);
      result(ws, msg.type, false, "Server hiccup — try again.");
    }
  });

  ws.on("close", () => leaveRoom(ws));
  ws.on("error", () => leaveRoom(ws));
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { leaveRoom(ws); ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_MS);

initDb()
  .catch(e => { DB_MODE = "memory"; store.pool = null; console.error("DB init failed, continuing in-memory:", e.message); })
  .finally(() => {
    server.listen(PORT, HOST, () => {
      console.log(`Cell Block V2 server listening on ${HOST}:${PORT} (db=${DB_MODE})`);
    });
  });

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down`);
  clearInterval(heartbeat);
  for (const ws of wss.clients) ws.terminate();
  wss.close(() => server.close(() => process.exit(0)));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
