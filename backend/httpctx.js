'use strict';
/* ============================================================
   Corte Comigo – backend/httpctx.js
   Contexto HTTP por requisição baseado em AsyncLocalStorage.

   Antes o token da requisição ficava em globais (__CC_REQUEST_TOKEN /
   __CC_HTTP) durante a execução dos métodos RPC. Métodos assíncronos
   podiam sobrepor requisições concorrentes e ler o token de outra
   pessoa. Com AsyncLocalStorage cada cadeia de promises enxerga
   somente o seu próprio token, sem custo de I/O.
   ============================================================ */

const { AsyncLocalStorage } = require('async_hooks');

const _als = new AsyncLocalStorage();

function obter() { return _als.getStore() || null; }

function rodar(ctx, fn) {
  return _als.run(ctx || { token: null, http: true }, fn);
}

module.exports = { obter, rodar };
