import { isSimSnapshot, type SimSnapshot } from '../types/sim.ts';

export interface SimConnection {
  snapshot: SimSnapshot | null;
  connected: boolean;
  error: string | null;
}
interface ClientOptions {
  url?: string;
  createSocket?: (url: string) => WebSocket;
  retryMs?: number;
  timeoutMs?: number;
}
interface Waiter {
  resolve: (snapshot: SimSnapshot) => void;
  reject: (reason: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}
export const endpoint = (where: Pick<Location,'protocol'|'host'>) =>
  (where.protocol === 'https:' ? 'wss://' : 'ws://') + where.host + '/ws/sim';

export function createSimClient(options: ClientOptions = {}) {
  let state: SimConnection = {snapshot:null, connected:false, error:null};
  const listeners = new Set<() => void>();
  const pending = new Map<string,Waiter>();
  let ws: WebSocket | null = null;
  let active = false, sequence = 0, retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function set(next: SimConnection) {
    state = next;
    for (const notify of listeners) notify();
  }
  function rejectAll(message: string) {
    for (const w of pending.values()) { clearTimeout(w.timeout); w.reject(new Error(message)); }
    pending.clear();
  }
  function retry() {
    if (!active) return;
    clearTimeout(timer);
    timer = setTimeout(connect, Math.min(10000, (options.retryMs ?? 500) * (2 ** Math.min(retries++,5))));
  }
  function connect() {
    if (!active || ws) return;
    let socket: WebSocket;
    try {
      const url = options.url ?? endpoint(location);
      socket = options.createSocket ? options.createSocket(url) : new WebSocket(url);
    } catch {
      set({snapshot:null,connected:false,error:'Chưa kết nối được máy chủ mô phỏng.'});
      retry(); return;
    }
    ws = socket;
    const current = () => active && ws === socket;
    const lost = () => {
      if (!current()) return;
      ws = null;
      rejectAll('Mất kết nối; lệnh sẽ không được gửi lại.');
      set({snapshot:null,connected:false,error:'Mất kết nối. Đang chờ máy chủ…'});
      if (socket.readyState < 2) socket.close();
      retry();
    };
    socket.addEventListener('open', () => {
      if (current()) set({snapshot:null,connected:true,error:null});
    });
    socket.addEventListener('close', lost);
    socket.addEventListener('error', lost);
    socket.addEventListener('message', (event) => {
      if (!current() || typeof event.data !== 'string') return;
      let msg;
      try { msg=JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'snapshot') {
        if (isSimSnapshot(msg.snapshot)) {
          retries=0; set({snapshot:msg.snapshot,connected:true,error:null});
        } else {
          set({snapshot:null,connected:true,error:'Snapshot không đúng hợp đồng.'});
        }
        return;
      }
      if ((msg.type !== 'result' && msg.type !== 'error') || typeof msg.id !== 'string') return;
      const w = pending.get(msg.id);
      if (!w) return;
      clearTimeout(w.timeout); pending.delete(msg.id);
      if (msg.type === 'result' && isSimSnapshot(msg.snapshot)) {
        set({snapshot:msg.snapshot,connected:true,error:null}); w.resolve(msg.snapshot);
      } else {
        w.reject(new Error(msg.type === 'error' ? 'Máy chủ từ chối lệnh.' : 'Phản hồi không đúng hợp đồng.'));
      }
    });
  }
  return {
    getState: () => state,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    start() { if (!active) { active=true; retries=0; connect(); } },
    stop() {
      active=false; clearTimeout(timer);
      const old=ws; ws=null;
      if (old && old.readyState < 2) old.close();
      rejectAll('Kết nối đã đóng.'); set({snapshot:null,connected:false,error:null});
    },
    sendCommand(op: string, payload: Record<string,unknown> = {}): Promise<SimSnapshot> {
      const socket=ws;
      if (!state.connected || !state.snapshot || socket?.readyState !== 1)
        return Promise.reject(new Error('Chưa có kết nối và snapshot trực tiếp.'));
      if (Object.hasOwn(payload,'id') || Object.hasOwn(payload,'op'))
        return Promise.reject(new Error('id và op là trường riêng của giao thức.'));
      const id='ui-'+(++sequence);
      return new Promise((resolve,reject) => {
        const timeout=setTimeout(() => {pending.delete(id); reject(new Error('Hết hạn chờ phản hồi; lệnh không được gửi lại.'));},options.timeoutMs ?? 10000);
        pending.set(id,{resolve,reject,timeout});
        try { socket.send(JSON.stringify({id,op,...payload})); }
        catch { clearTimeout(timeout); pending.delete(id); reject(new Error('Không gửi được lệnh.')); }
      });
    }
  };
}
