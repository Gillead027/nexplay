import { useCallback, useEffect, useState } from 'react';
import { RECONNECT_GRACE_MS, resolveConnectivity, type ConnectivityState, type ServerHealth } from './connectivity';
import { isRealtimeConnected, onRealtimeStatus, reconnectRealtimeNow } from './realtime';
import { probeServer } from './serverHealth';

export function useConnectivity(): { state: ConnectivityState; retryNow: () => void } {
  const [socketConnected, setSocketConnected] = useState(() => isRealtimeConnected());
  const [browserOnline, setBrowserOnline] = useState(() => navigator.onLine);
  const [disconnectedSince, setDisconnectedSince] = useState<number | null>(() => isRealtimeConnected() ? null : Date.now());
  const [serverHealth, setServerHealth] = useState<ServerHealth>('unknown');
  const [retry, setRetry] = useState(0);
  const [, rerender] = useState(0);

  useEffect(() => onRealtimeStatus((connected) => {
    setSocketConnected(connected);
    setDisconnectedSince(previous => connected ? null : (previous ?? Date.now()));
  }), []);

  useEffect(() => {
    const goOnline = () => { setBrowserOnline(true); reconnectRealtimeNow(); };
    const goOffline = () => setBrowserOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  useEffect(() => {
    setServerHealth('unknown');
    if (socketConnected || !browserOnline || disconnectedSince === null) return;
    let active = true, failures = 0;
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      rerender(count => count + 1);
      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 3_000);
      let reachable = false;
      try { reachable = await probeServer(controller.signal); } catch { /* Próximo ciclo tenta de novo. */ }
      finally { clearTimeout(timeout); }
      if (!active) return;
      failures = reachable ? 0 : failures + 1;
      if (reachable) setServerHealth('reachable');
      else if (failures >= 2) setServerHealth('unreachable');
      timer = setTimeout(() => { void check(); }, 5_000);
    }
    // Não sonda quando o chat está conectado e não sobrepõe pedidos.
    timer = setTimeout(() => { void check(); }, Math.max(0, RECONNECT_GRACE_MS - (Date.now() - disconnectedSince)));
    return () => { active = false; clearTimeout(timer); controller?.abort(); };
  }, [socketConnected, browserOnline, disconnectedSince, retry]);

  const state = resolveConnectivity({ socketConnected, browserOnline, serverHealth,
    disconnectedForMs: disconnectedSince === null ? 0 : Date.now() - disconnectedSince });
  const retryNow = useCallback(() => { reconnectRealtimeNow(); setRetry(count => count + 1); }, []);
  return { state, retryNow };
}
