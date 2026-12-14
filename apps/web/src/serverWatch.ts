// A tela guardada no aparelho atende novas aberturas sem servidor. Uma falha da
// API durante o uso só mostra o aviso de conexão: recarregar encerraria a voz.
export function installServerWatch(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js').catch((error: unknown) => console.warn('service worker não registrou', error));
}
