/**
 * Tap to stamp: one Durable Object per café, used only as a doorbell. D1 keeps the waiting list.
 * The stamp page holds a WebSocket here (Hibernation API: nothing is billed while it is idle);
 * a tap rings it, and every open stamp page then fetches the list from /api.
 * The Worker checks the page's ticket before a socket reaches this object (index.js).
 */
export class TapBell {
  constructor(ctx) {
    this.ctx = ctx;
    // The page's keep-alive is answered without waking this object.
    if (typeof WebSocketRequestResponsePair === 'function') {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
  }

  async fetch(req) {
    if (new URL(req.url).pathname === '/ring') {
      let rung = 0;
      for (const ws of this.ctx.getWebSockets()) {
        try { ws.send('ring'); rung++; } catch { /* a closed socket: Cloudflare drops it */ }
      }
      return new Response(String(rung));
    }
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected a websocket', { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  // The page sends nothing else; anything that does arrive is ignored.
  webSocketMessage() {}

  webSocketClose(ws, code) {
    try { ws.close(code, 'closed'); } catch { /* already closed */ }
  }
}
