// Tela mostrada quando o servidor não responde. O mesmo arquivo roda em três lugares: no navegador (entregue pelo
// service worker), no app antigo (idem) e no app 0.2.23 em diante (direto do disco). Sem dependências de propósito.
(function () {
  var RETURN_AT = new Date('2026-11-23T00:00:00-03:00').getTime();
  var DAY_MS = 86400000;
  var CHECK_EVERY_MS = 30000;

  var msLeft = RETURN_AT - Date.now();
  if (msLeft > 0) {
    var days = Math.ceil(msLeft / DAY_MS);
    document.getElementById('left').textContent = days === 1 ? 'falta 1 dia' : 'faltam ' + days + ' dias';
  } else {
    // Passou da data: a tela continua útil para qualquer queda, então para de prometer dia.
    document.title = 'NexPlay indisponível';
    document.getElementById('title').textContent = 'Não conseguimos falar com o servidor';
    document.getElementById('lead').textContent = 'Confira a sua internet. Se ela estiver bem, o servidor ainda está acordando.';
    document.getElementById('date').hidden = true;
    document.getElementById('note').textContent = 'Esta tela abre o NexPlay sozinha assim que ele responder.';
  }

  // Botões de janela: só existem no app, que tem a ponte com o Windows.
  var bridge = window.desktop;
  if (bridge && typeof bridge.windowAction === 'function') {
    var titlebar = document.getElementById('titlebar');
    titlebar.hidden = false;
    titlebar.addEventListener('click', function (event) {
      var button = event.target.closest('button');
      if (button) bridge.windowAction(button.getAttribute('data-action'));
    });
  }

  // Quando o servidor voltar, entra sozinho. No disco quem vigia é o processo principal do app, e em /suspensao.html
  // (a prévia aberta de propósito) recarregar só traria esta mesma tela.
  if (location.protocol === 'file:' || /\/suspensao\.html$/.test(location.pathname)) return;
  setInterval(function () {
    fetch('/api/health', { cache: 'no-store', headers: { 'ngrok-skip-browser-warning': '1' }, signal: AbortSignal.timeout(10000) })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (body) { if (body && body.status === 'ok') location.reload(); })
      .catch(function () {});
  }, CHECK_EVERY_MS);
})();
