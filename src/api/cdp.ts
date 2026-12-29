import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import type { SessionPool } from '../sessions/pool.js';
import type { Session } from '../sessions/session.js';
import type { Logger } from '../logger.js';

/**
 * WebSocket CDP proxy. A remote Playwright/Puppeteer client connects to
 * wss://.../v1/connect/:id and drives the browser directly over the Chrome
 * DevTools Protocol. We pipe frames verbatim between the client and Chromium's
 * internal CDP endpoint — the power-user escape hatch beyond the REST primitives.
 *
 * The session id only controls the lifetime of the connection. CDP itself is
 * browser-wide and unfiltered, so it is not confined to that session.
 */
export async function registerCdpProxy(app: FastifyInstance, pool: SessionPool, log: Logger): Promise<void> {
  app.get('/v1/connect/:id', { websocket: true }, (socket, req) => {
    const { id } = req.params as { id: string };

    // Validate the session and CDP availability before wiring anything up.
    let session: Session;
    try {
      session = pool.get(id);
    } catch {
      socket.close(1008, 'session_not_found');
      return;
    }
    const endpoint = pool.getCdpEndpoint();
    if (!endpoint) {
      socket.close(1011, 'cdp_unavailable');
      return;
    }

    const upstream = new WebSocket(endpoint);
    const pending: Array<{ data: Buffer; isBinary: boolean }> = [];

    // `ws` hands text frames over as Buffers too, so the frame type has to be
    // passed on explicitly: Chromium's DevTools endpoint only speaks text.
    // Deleting, idle-sweeping or stopping the session ends the connection.
    const unsubscribe = session.onClose(() => {
      socket.close(1008, 'session_closed');
      upstream.close();
    });

    upstream.on('open', () => {
      if (session.isClosed) return;
      for (const { data, isBinary } of pending) upstream.send(data, { binary: isBinary });
      pending.length = 0;
    });
    upstream.on('message', (data, isBinary) => {
      if (!session.isClosed && socket.readyState === socket.OPEN) socket.send(data as Buffer, { binary: isBinary });
    });
    upstream.on('close', () => socket.close());
    upstream.on('error', (err) => {
      log.warn({ err, sessionId: id }, 'CDP upstream error');
      socket.close(1011, 'cdp_error');
    });

    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (session.isClosed) return;
      // Only client frames count as activity: upstream events are browser-wide,
      // so other sessions' traffic would keep this one alive.
      session.touch();
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
      else pending.push({ data, isBinary });
    });
    socket.on('close', () => {
      unsubscribe();
      upstream.close();
    });
    socket.on('error', () => upstream.close());
  });
}
