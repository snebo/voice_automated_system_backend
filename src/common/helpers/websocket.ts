import { WebSocket } from 'ws';

// helpers/websocket.ts
export const isOpen = (ws: WebSocket) => ws.readyState === WebSocket.OPEN;
