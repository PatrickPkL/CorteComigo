/* ============================================================
   Corte Comigo – boot-espera.js
   Roda na página de espera enquanto o backend carrega o banco.
   Consulta /health a cada 300ms e recarrega a página no instante
   em que o app fica pronto — o usuário não precisa apertar F5.
   ============================================================ */

(function () {
  'use strict';

  var status = document.getElementById('ccw-status');
  var inicio = Date.now();
  var pausado = false;

  function recarregar() {
    if (pausado) return;
    pausado = true;
    window.location.reload();
  }

  function tentar() {
    fetch('/health', { cache: 'no-store', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j && j.ready) return recarregar();
        if (status && Date.now() - inicio > 12000) {
          status.textContent = 'Ainda preparando o banco de dados… já vai abrir.';
        }
        setTimeout(tentar, 300);
      })
      .catch(function () {
        /* servidor reiniciando/instável: tenta de novo mais devagar */
        setTimeout(tentar, 700);
      });
  }

  setTimeout(tentar, 150);
})();
