// Cuida da tela de servidor fora do ar (public/suspensao.html). O service worker a guarda no aparelho para ela abrir sem
// servidor, e o vigia abaixo leva até ela quem já estava com o NexPlay aberto quando o servidor caiu.
const CHECK_EVERY_MS = 30_000;
const CHECK_TIMEOUT_MS = 10_000;
// Quatro falhas seguidas = dois minutos sem resposta: uma reinicialização do servidor não derruba ninguém de uma chamada.
const FAILURES_BEFORE_SCREEN = 4;

export function installServerWatch(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js').catch((error: unknown) => console.warn('service worker não registrou', error));

  let failures = 0;
  setInterval(() => {
    // Sem internet a culpa não é do servidor. Erro HTTP (502 de uma publicação) também não: só conta a falta de resposta.
    if (!navigator.onLine) return;
    fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
      .then(() => {
        failures = 0;
      })
      .catch(() => {
        failures += 1;
        // Sem service worker no controle, recarregar levaria ao erro do navegador em vez da tela.
        if (failures >= FAILURES_BEFORE_SCREEN && navigator.serviceWorker.controller) window.location.reload();
      });
  }, CHECK_EVERY_MS);
}
