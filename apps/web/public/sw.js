// Service worker do NexPlay. Faz uma coisa só: quando o servidor não responde a uma abertura de página, entrega a tela
// /suspensao.html guardada no aparelho (o site mora no mesmo servidor, então sem isso a pessoa veria o erro do navegador).
// Com o servidor no ar tudo segue direto para a rede: nada do app é guardado aqui, então nunca há versão velha presa.
const CACHE = 'nexplay-suspensao-v2';
const SCREEN = ['suspensao.html', 'suspensao.css', 'suspensao.js', 'logo-320.png'];
// Servidor que some sem responder faz o navegador esperar dezenas de segundos antes de desistir.
const NAVIGATION_TIMEOUT_MS = 10000;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SCREEN.map((file) => `/${file}`))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('nexplay-suspensao-') && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

function navigateOrScreen(request) {
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), NAVIGATION_TIMEOUT_MS));
  return Promise.race([fetch(request), timeout])
    .then((response) => (response.status >= 502 && response.status <= 504 ? caches.match('/suspensao.html').then((screen) => screen || response) : response))
    .catch(() => caches.match('/suspensao.html').then((screen) => screen || Response.error()));
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    if (url.pathname.startsWith('/api/')) return;
    event.respondWith(navigateOrScreen(request));
    return;
  }
  // A tela usa caminhos relativos e pode abrir em /convite/CÓDIGO: reconhece os arquivos dela pelo nome.
  const file = SCREEN.find((name) => url.pathname.endsWith(`/${name}`));
  if (file) event.respondWith(caches.match(`/${file}`).then((cached) => cached || fetch(request)));
});
