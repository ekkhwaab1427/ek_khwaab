import { getRoomsWsUrl } from "@/lib/neon-client";

export type Role = "host" | "guest";

export type PresenceMeta = {
  uid: string;
  role: Role;
  takhallus: string;
  t0: number;
  pos: number;
  playing: boolean;
  trackId: string;
};

export type SyncMessage = {
  seq: number;
  pos: number;
  sentAt: number;
  playing: boolean;
  rate: number;
  trackId: string;
};

export type TrackMessage = { trackId: string; pos: number; playing: boolean };

export type RoomHandlers = {
  uid: string;
  token: string;
  onPresence: (state: Record<string, PresenceMeta[]>) => void;
  onJoin: (key: string, newPresences: PresenceMeta[]) => void;
  onLeave: (key: string) => void;
  onSync: (payload: SyncMessage) => void;
  onPing: (payload: { t: number }) => void;
  onPong: (payload: { pingT: number; hostT: number }) => void;
  onRequestState: () => void;
  onBye: () => void;
  onTrack: (payload: TrackMessage) => void;
  onStatus: (channel: "presence" | "sync", status: string) => void;
};

export function openRoom(code: string, handlers: RoomHandlers) {
  const wsUrl = getRoomsWsUrl(code, handlers.token);
  if (!wsUrl) {
    queueMicrotask(() => handlers.onStatus("presence", "CHANNEL_ERROR"));
    return {
      track: (_state: PresenceMeta) => {},
      send: (_event: string, _payload: unknown) => {},
      close: () => {},
    };
  }

  let closed = false;
  let lastMeta: PresenceMeta | null = null;
  const ws = new WebSocket(wsUrl);

  ws.addEventListener("open", () => {
    handlers.onStatus("presence", "SUBSCRIBED");
    handlers.onStatus("sync", "SUBSCRIBED");
    if (lastMeta) {
      ws.send(JSON.stringify({ type: "track_presence", meta: lastMeta }));
    }
  });

  ws.addEventListener("message", (evt) => {
    let msg: { type?: string; state?: unknown; key?: string; newPresences?: unknown; event?: string; payload?: unknown };
    try {
      msg = JSON.parse(String(evt.data));
    } catch {
      return;
    }

    if (msg.type === "presence_state" && msg.state && typeof msg.state === "object") {
      handlers.onPresence(msg.state as Record<string, PresenceMeta[]>);
    } else if (msg.type === "presence_join" && msg.key) {
      handlers.onJoin(msg.key, (msg.newPresences as PresenceMeta[]) || []);
    } else if (msg.type === "presence_leave" && msg.key) {
      handlers.onLeave(msg.key);
    } else if (msg.type === "broadcast") {
      switch (msg.event) {
        case "sync":
          handlers.onSync(msg.payload as SyncMessage);
          break;
        case "ping":
          handlers.onPing(msg.payload as { t: number });
          break;
        case "pong":
          handlers.onPong(msg.payload as { pingT: number; hostT: number });
          break;
        case "request_state":
          handlers.onRequestState();
          break;
        case "bye":
          handlers.onBye();
          break;
        case "track":
          handlers.onTrack(msg.payload as TrackMessage);
          break;
      }
    }
  });

  ws.addEventListener("error", () => {
    if (!closed) handlers.onStatus("presence", "CHANNEL_ERROR");
  });

  ws.addEventListener("close", () => {
    if (!closed) handlers.onStatus("presence", "CLOSED");
  });

  return {
    track: (state: PresenceMeta) => {
      lastMeta = state;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "track_presence", meta: state }));
      }
    },
    send: (event: string, payload: unknown) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "broadcast", event, payload }));
      }
    },
    close: () => {
      closed = true;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    },
  };
}
