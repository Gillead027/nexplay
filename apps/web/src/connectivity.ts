export type ConnectivityState = 'online' | 'offline' | 'checking' | 'reconnecting' | 'server-unavailable';
export type ServerHealth = 'unknown' | 'reachable' | 'unreachable';

// Recarregar a página ou perder a rede por um instante fecha o socket e reabre logo em
// seguida. Sem carência o aviso piscaria a cada reconexão rápida.
export const RECONNECT_GRACE_MS = 3_000;

export function resolveConnectivity({
  socketConnected,
  browserOnline,
  disconnectedForMs,
  serverHealth = 'unknown',
}: {
  socketConnected: boolean;
  browserOnline: boolean;
  disconnectedForMs: number;
  serverHealth?: ServerHealth;
}): ConnectivityState {
  if (!browserOnline) return 'offline';
  if (socketConnected) return 'online';
  if (disconnectedForMs < RECONNECT_GRACE_MS) return 'online';
  if (serverHealth === 'unreachable') return 'server-unavailable';
  return serverHealth === 'reachable' ? 'reconnecting' : 'checking';
}

export function connectivityMessage(state: ConnectivityState): string | null {
  if (state === 'offline') return 'O aparelho está sem conexão com a internet. Os envios não confirmados precisam ser conferidos.';
  if (state === 'checking') return 'Chat desconectado. Verificando a conexão com o servidor…';
  if (state === 'reconnecting') return 'O servidor respondeu. Reconectando o chat…';
  if (state === 'server-unavailable') return 'Não conseguimos alcançar o servidor. A conexão será tentada novamente automaticamente.';
  return null;
}
