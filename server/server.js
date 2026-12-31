// Cell Block V2 — authoritative unified WebSocket server.
// One server for Web, Windows (PWA) and Android (Capacitor) clients.
// No dependencies beyond `ws`. Rooms are in-memory: presence and relay only,
// each client persists its own progression locally.
import http from "node:http";
import { WebSocketServer } from "ws";

const PORT = Number(process.env.PORT) || 8080;
const HOST = "0.0.0.0";
const HEARTBEAT_MS = 30_000;
const MAX_STATE_PER_SECOND = 30;
const MAX_NAME_LENGTH = 24;
const MAX_CHAT_LENGTH = 200;
const MAX_COORD = 10_000;
const startedAt = Date.now();

// roomId -> Map(playerId -> { ws, state })
const rooms = new Map();

function playerCount() {
  let total = 0;
  for (const room of rooms.values()) total += room.size;
  return total;
}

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
      ok: true,
      players: playerCount(),
      rooms: rooms.size,
      uptime: Math.floor((Date.now() - startedAt) / 1000)
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Not found");
});

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

// --- sanitising helpers -----------------------------------------------------

function cleanText(value, maxLength) {
  if (typeof value !== "string") return "";
  // Strip control characters, collapse whitespace, cap length.
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function cleanId(value) {
  if (typeof value !== "string") return "";
  return value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
}

function cleanCoord(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-MAX_COORD, Math.min(MAX_COORD, n));
}

function cleanColor(value) {
  if (typeof value !== "string") return "#e8871e";
  return /^#[0-9a-fA-F]{6}$/.test(value) ? value : "#e8871e";
}

function cleanLevel(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(999, n));
}

function publicState(playerId, raw) {
  return {
    playerId,
    x: cleanCoord(raw.x),
    y: cleanCoord(raw.y),
    dir: cleanText(raw.dir, 8) || "down",
    name: cleanText(raw.name, MAX_NAME_LENGTH) || "Inmate",
    color: cleanColor(raw.color),
    level: cleanLevel(raw.level)
  };
}

function send(ws, message) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
}

function broadcast(room, message, exceptPlayerId = null) {
  const data = JSON.stringify(message);
  for (const [playerId, entry] of room) {
    if (playerId === exceptPlayerId) continue;
    if (entry.ws.readyState === entry.ws.OPEN) entry.ws.send(data);
  }
}

function leaveRoom(ws) {
  const { roomId, playerId } = ws.session || {};
  if (!roomId || !playerId) return;
  const room = rooms.get(roomId);
  if (room && room.get(playerId)?.ws === ws) {
    room.delete(playerId);
    broadcast(room, { type: "player_left", playerId });
    if (room.size === 0) rooms.delete(roomId);
    console.log(`leave room=${roomId} player=${playerId} players=${playerCount()}`);
  }
  ws.session = null;
}

// --- connection handling ----------------------------------------------------

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.session = null;
  ws.stateWindowStart = Date.now();
  ws.stateCount = 0;

  ws.on("pong", () => { ws.isAlive = true; });

  ws.on("message", (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return; // ignore malformed JSON
    }
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "join") {
      const roomId = cleanId(msg.roomId) || "global";
      const playerId = cleanId(msg.playerId);
      if (!playerId) return;
      leaveRoom(ws); // a socket re-joining leaves its previous room first
      let room = rooms.get(roomId);
      if (!room) {
        room = new Map();
        rooms.set(roomId, room);
      }
      // Same player reconnecting: drop the stale socket.
      const existing = room.get(playerId);
      if (existing && existing.ws !== ws) {
        existing.ws.session = null;
        existing.ws.terminate();
      }
      const state = publicState(playerId, msg);
      room.set(playerId, { ws, state });
      ws.session = { roomId, playerId };
      const others = [];
      for (const [id, entry] of room) {
        if (id !== playerId) others.push(entry.state);
      }
      send(ws, { type: "welcome", playerId, players: others });
      broadcast(room, { type: "player_joined", ...state }, playerId);
      console.log(`join room=${roomId} player=${playerId} players=${playerCount()}`);
      return;
    }

    if (!ws.session) return; // everything else requires a joined session
    const { roomId, playerId } = ws.session;
    const room = rooms.get(roomId);
    if (!room) return;

    if (msg.type === "state") {
      // Rate limit: drop state messages beyond ~30/sec per socket.
      const now = Date.now();
      if (now - ws.stateWindowStart >= 1000) {
        ws.stateWindowStart = now;
        ws.stateCount = 0;
      }
      ws.stateCount += 1;
      if (ws.stateCount > MAX_STATE_PER_SECOND) return;
      const entry = room.get(playerId);
      if (!entry) return;
      entry.state = publicState(playerId, { ...entry.state, ...msg });
      broadcast(room, { type: "state", ...entry.state }, playerId);
      return;
    }

    if (msg.type === "chat") {
      const text = cleanText(msg.text, MAX_CHAT_LENGTH);
      if (!text) return;
      const entry = room.get(playerId);
      const name = entry ? entry.state.name : "Inmate";
      broadcast(room, { type: "chat", playerId, name, text });
      return;
    }

    if (msg.type === "leave") {
      leaveRoom(ws);
    }
  });

  ws.on("close", () => leaveRoom(ws));
  ws.on("error", () => leaveRoom(ws));
});

// Heartbeat: terminate sockets that stop answering pings (dead mobile links).
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      leaveRoom(ws);
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_MS);

server.listen(PORT, HOST, () => {
  console.log(`Cell Block V2 server listening on ${HOST}:${PORT}`);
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
