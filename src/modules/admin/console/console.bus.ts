import { EventEmitter } from 'events';

// Tells the open admin consoles (websocket /admin/ws) that a resource changed, so their screens refresh at once.
export const adminBus = new EventEmitter();
export const emitAdminChange = (topic: string) => adminBus.emit('change', topic);