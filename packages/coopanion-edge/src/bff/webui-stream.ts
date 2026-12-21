import type { WebSocket } from 'ws';

export interface LocalWebUiStream {
  readonly open: boolean;
  send(data: string): void;
  close(reason?: string): void;
  onMessage(cb: (text: string) => void): void;
  onClose(cb: () => void): void;
}

/** 把 `ws` 的 WebSocket 连接适配为 Cortico 的 `WebUiStream` 契约，并在挂监听前先缓冲消息。 */
export function adaptWebSocketToWebUiStream(ws: WebSocket): LocalWebUiStream {
  const messageCbs: Array<(text: string) => void> = [];
  const closeCbs: Array<() => void> = [];
  const pending: string[] = [];
  let closed = false;

  const fireClose = () => {
    if (closed) return;
    closed = true;
    for (const cb of [...closeCbs]) {
      try { cb(); } catch { /* ignore */ }
    }
    closeCbs.length = 0;
  };

  ws.on('message', (data) => {
    const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
    if (messageCbs.length === 0) {
      if (pending.length < 64) pending.push(text);
      return;
    }
    for (const cb of [...messageCbs]) {
      try { cb(text); } catch { /* ignore */ }
    }
  });
  ws.on('close', fireClose);
  ws.on('error', () => {
    try { ws.terminate(); } catch { /* ignore */ }
    fireClose();
  });

  return {
    get open() {
      return !closed && ws.readyState === 1;
    },
    send(data: string) {
      if (closed || ws.readyState !== 1) return;
      try { ws.send(data); } catch { /* ignore */ }
    },
    close(reason?: string) {
      try { ws.close(1000, reason?.slice(0, 120)); } catch {
        try { ws.terminate(); } catch { /* ignore */ }
        fireClose();
      }
    },
    onMessage(cb: (text: string) => void) {
      messageCbs.push(cb);
      if (pending.length > 0) {
        const drained = pending.splice(0, pending.length);
        for (const text of drained) {
          try { cb(text); } catch { /* ignore */ }
        }
      }
    },
    onClose(cb: () => void) {
      if (closed) {
        try { cb(); } catch { /* ignore */ }
        return;
      }
      closeCbs.push(cb);
    },
  };
}
