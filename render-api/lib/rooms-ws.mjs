import { WebSocketServer } from "ws";
import { verifyBearerToken } from "./auth-jwt.mjs";
import { query } from "./db.mjs";

const ROOM_CODE_RE = /^[2-9A-HJKMNP-Z]{6}$/;

/**
 * Hum-Nawa real-time WebSocket hub for 2-person synced listening rooms.
 * Multiplexes presence + broadcast transport events (`sync`, `ping`, `pong`,
 * `request_state`, `bye`, `track`) over a single authenticated socket at /ws/rooms.
 */
export function attachRoomsWebSocket(server, { allowedOrigins }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  // Map<roomCode, Map<WebSocket, { uid: string, meta: object | null }>>
  const rooms = new Map();

  function snapshotPresence(roomMap) {
    const byKey = {};
    for (const entry of roomMap.values()) {
      if (!entry.meta) continue;
      if (!byKey[entry.uid]) byKey[entry.uid] = [];
      byKey[entry.uid].push(entry.meta);
    }
    return byKey;
  }

  function sendJson(ws, data) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  function broadcastExcept(roomMap, senderWs, data) {
    const encoded = JSON.stringify(data);
    for (const ws of roomMap.keys()) {
      if (ws !== senderWs && ws.readyState === ws.OPEN) {
        ws.send(encoded);
      }
    }
  }

  function broadcastAll(roomMap, data) {
    const encoded = JSON.stringify(data);
    for (const ws of roomMap.keys()) {
      if (ws.readyState === ws.OPEN) {
        ws.send(encoded);
      }
    }
  }

  server.on("upgrade", async (req, socket, head) => {
    try {
      const origin = req.headers.origin;
      if (origin && allowedOrigins && !allowedOrigins.has(origin)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }

      const url = new URL(req.url || "/", "http://localhost");
      if (url.pathname !== "/ws/rooms") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      const code = (url.searchParams.get("code") || "").toUpperCase();
      const token = url.searchParams.get("token") || "";
      if (!ROOM_CODE_RE.test(code)) {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }

      const authUser = await verifyBearerToken(token).catch(() => null);
      if (!authUser) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, { code, uid: authUser.userId });
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on("connection", (ws, { code, uid }) => {
    if (!rooms.has(code)) rooms.set(code, new Map());
    const roomMap = rooms.get(code);
    const clientState = { uid, meta: null };
    roomMap.set(ws, clientState);

    ws.isAlive = true;
    ws.on("pong", () => {
      ws.isAlive = true;
    });

    // Send initial presence state right away
    sendJson(ws, { type: "presence_state", state: snapshotPresence(roomMap) });

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== "string") return;

      if (msg.type === "track_presence" && msg.meta && typeof msg.meta === "object") {
        const wasPresent = Boolean(clientState.meta);
        clientState.meta = { ...msg.meta, uid };
        const state = snapshotPresence(roomMap);
        broadcastAll(roomMap, { type: "presence_state", state });
        if (!wasPresent) {
          broadcastExcept(roomMap, ws, {
            type: "presence_join",
            key: uid,
            newPresences: [clientState.meta],
          });
        }
        return;
      }

      if (msg.type === "broadcast" && typeof msg.event === "string") {
        broadcastExcept(roomMap, ws, {
          type: "broadcast",
          event: msg.event,
          payload: msg.payload ?? {},
        });
      }
    });

    ws.on("close", () => {
      const current = rooms.get(code);
      if (!current) return;
      current.delete(ws);
      broadcastAll(current, { type: "presence_leave", key: uid });
      broadcastAll(current, { type: "presence_state", state: snapshotPresence(current) });
      if (current.size === 0) {
        rooms.delete(code);
      }
      // Best-effort seat cleanup matching the room TTL table
      query(
        `DELETE FROM public.room_sessions rs
          USING public.public_shayars s
          WHERE rs.room_code = $1 AND s.auth_user_id = $2 AND rs.user_uid = s.shayar_uid`,
        [code, uid],
      ).catch(() => {});
    });
  });

  const pingInterval = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30_000);
  pingInterval.unref();

  return {
    close: () => {
      clearInterval(pingInterval);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
