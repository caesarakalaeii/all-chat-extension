import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';

/**
 * Mock All-Chat gateway on localhost:8080 (the API_URL of test builds).
 *
 * - GET  /api/v1/auth/streamers/:name   any name is a public streamer
 * - WS   /ws/chat/:name                 viewer socket; answers app-level ping with pong
 *
 * Test control (specs run in worker processes, so they drive it over HTTP):
 * - GET  /__mock/connections            every socket opened since the last reset
 * - POST /__mock/chat   {streamer,text} chat_message to the streamer's live sockets
 * - POST /__mock/freeze {streamer}      make its live sockets half-open: stop
 *                                       reading and writing without closing, so
 *                                       the client still sees readyState OPEN
 * - POST /__mock/reset                  close every socket, forget history
 */

interface MockConnection {
  streamer: string;
  since: string | null;
  socket: WebSocket;
  frozen: boolean;
}

let server: http.Server | null = null;
let wss: WebSocketServer | null = null;
let connections: MockConnection[] = [];
let seq = 0;

function live(streamer: string): MockConnection[] {
  return connections.filter((c) => c.streamer === streamer && !c.frozen && c.socket.readyState === WebSocket.OPEN);
}

function readJson(req: http.IncomingMessage): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); }
    });
  });
}

async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(body));
  };

  const streamerMatch = url.pathname.match(/^\/api\/v1\/auth\/streamers\/([^/]+)$/);
  if (streamerMatch) {
    const username = decodeURIComponent(streamerMatch[1]);
    return reply(200, {
      username,
      display_name: username,
      viewer_public: true,
      platforms: [{ platform: 'twitch', channel_id: username, channel_name: username }],
    });
  }

  if (url.pathname === '/__mock/connections') {
    return reply(200, connections.map((c) => ({
      streamer: c.streamer,
      since: c.since,
      open: c.socket.readyState === WebSocket.OPEN,
    })));
  }

  if (req.method === 'POST' && url.pathname === '/__mock/chat') {
    const { streamer, text } = await readJson(req);
    const timestamp = new Date().toISOString();
    const targets = live(streamer);
    for (const c of targets) {
      c.socket.send(JSON.stringify({
        type: 'chat_message',
        timestamp,
        data: {
          id: `mock-${++seq}`,
          platform: 'twitch',
          timestamp,
          message: { text },
          user: { username: 'mockuser', display_name: 'mockuser', badges: [] },
        },
      }));
    }
    return reply(200, { delivered: targets.length });
  }

  if (req.method === 'POST' && url.pathname === '/__mock/freeze') {
    const { streamer } = await readJson(req);
    const targets = live(streamer);
    for (const c of targets) {
      c.frozen = true;
      (c.socket as unknown as { _socket: { pause(): void } })._socket.pause();
    }
    return reply(200, { frozen: targets.length });
  }

  if (req.method === 'POST' && url.pathname === '/__mock/reset') {
    for (const c of connections) c.socket.terminate();
    connections = [];
    return reply(200, {});
  }

  reply(404, { error: 'not found' });
}

export async function startMockWsServer(port = 8080): Promise<void> {
  server = http.createServer((req, res) => { void handleHttp(req, res); });
  wss = new WebSocketServer({ server });

  wss.on('connection', (socket: WebSocket, req: http.IncomingMessage) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const conn: MockConnection = {
      streamer: decodeURIComponent(url.pathname.split('/').pop() ?? ''),
      since: url.searchParams.get('since'),
      socket,
      frozen: false,
    };
    connections.push(conn);

    socket.send(
      JSON.stringify({
        type: 'connected',
        data: { overlay_id: 'test-overlay' },
        timestamp: new Date().toISOString(),
      })
    );

    socket.on('message', (raw: Buffer) => {
      if (conn.frozen) return;
      let msg: { type?: string };
      try {
        msg = JSON.parse(raw.toString()) as { type?: string };
      } catch {
        return;
      }
      if (msg.type === 'ping') {
        socket.send(JSON.stringify({ type: 'pong' }));
      }
    });
  });

  await new Promise<void>((resolve) => server!.listen(port, resolve));
}

export async function stopMockWsServer(): Promise<void> {
  if (!server) return;
  for (const c of connections) c.socket.terminate();
  connections = [];
  wss?.close();
  await new Promise<void>((resolve, reject) => server!.close((err) => (err ? reject(err) : resolve())));
  server = null;
  wss = null;
}
