import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { requireStaff } from '../../middleware/auth';
import { adminBus } from './console/console.bus';

// =====================================================================
// Live refresh for the admin console: ws://host/admin/ws (staff session cookie required).
// The console reads { topic } messages: it refreshes the queries of that resource (or all of them when there is no topic).
//  * Every successful write in the console API sends the resource name, so a second admin sees the change at once.
//  * A light heartbeat every 20 s refreshes the overview and the notification bell.
// =====================================================================

export async function adminWebSocket(app: FastifyInstance) {
  const sockets = new Set<WebSocket>();
  const broadcast = (topic: string) => {
    const message = JSON.stringify({ topic });
    for (const s of sockets) if (s.readyState === 1) s.send(message);
  };

  adminBus.on('change', broadcast);
  const heartbeat = setInterval(() => broadcast('notifications'), 20_000);
  heartbeat.unref();

  app.addHook('onClose', async () => {
    clearInterval(heartbeat);
    adminBus.off('change', broadcast);
    for (const s of sockets) s.terminate();
    sockets.clear();
  });

  app.get('/admin/ws', { websocket: true, preHandler: requireStaff }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
    // The console may send a ping; answering keeps proxies from closing an idle connection
    socket.on('message', (raw) => {
      if (raw.toString().includes('ping')) socket.send(JSON.stringify({ type: 'pong' }));
    });
  });
}