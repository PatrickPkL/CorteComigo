(function () {
  'use strict';

  if (window.CCReferral) return;

  var REF_KEY = 'cc_ref_first_v1';
  var VISITOR_KEY = 'cc_ref_visitor_v1';
  var PENDING_KEY = 'cc_ref_pending_v1';
  var SENT_KEY = 'cc_ref_sent_v1';
  var CONSENT_KEY = 'cc_cookie_consent_v1';
  var WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
  var ALFABETO = 'abcdefghijklmnopqrstuvwxyz0123456789';

  function safeGet(store, key) {
    try { return store.getItem(key); } catch (e) { return null; }
  }

  function safeSet(store, key, value) {
    try { store.setItem(key, value); } catch (e) { /* sem persistência */ }
  }

  function safeDel(store, key) {
    try { store.removeItem(key); } catch (e) { /* sem persistência */ }
  }

  function lerJson(store, key) {
    var raw = safeGet(store, key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }

  function codigoValido(code) {
    return /^[A-Z0-9]{4,20}$/.test(String(code || ''));
  }

  function codigoDaUrl() {
    try {
      var code = new URLSearchParams(window.location.search).get('ref');
      code = String(code || '').trim().toUpperCase();
      return codigoValido(code) ? code : '';
    } catch (e) {
      return '';
    }
  }

  function decisaoConsentimento() {
    if (window.CCCookieConsent && typeof window.CCCookieConsent.getDecision === 'function') {
      return window.CCCookieConsent.getDecision();
    }
    var raw = safeGet(window.localStorage, CONSENT_KEY);
    if (!raw) return null;
    try {
      var d = JSON.parse(raw);
      return d && typeof d.marketing === 'boolean' ? d : null;
    } catch (e) {
      return null;
    }
  }

  function marketingPermitido() {
    var d = decisaoConsentimento();
    return !!(d && d.marketing === true);
  }

  function visitanteId() {
    var id = safeGet(window.localStorage, VISITOR_KEY);
    if (/^[A-Za-z0-9_-]{8,128}$/.test(String(id || ''))) return id;
    var bytes = new Uint8Array(18);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    id = '';
    for (var j = 0; j < bytes.length; j++) id += ALFABETO[bytes[j] % ALFABETO.length];
    safeSet(window.localStorage, VISITOR_KEY, id);
    return id;
  }

  function primeiroClique() {
    var atual = lerJson(window.localStorage, REF_KEY);
    if (atual && codigoValido(atual.code) && Number(atual.ts) > 0) {
      if (Date.now() - Number(atual.ts) <= WINDOW_MS) {
        safeDel(window.sessionStorage, PENDING_KEY);
        return atual.code;
      }
      safeDel(window.localStorage, REF_KEY);
    }
    var pendente = safeGet(window.sessionStorage, PENDING_KEY);
    var code = codigoValido(pendente) ? pendente : '';
    if (!code) return '';
    var registro = { code: code, ts: Date.now() };
    safeSet(window.localStorage, REF_KEY, JSON.stringify(registro));
    safeDel(window.sessionStorage, PENDING_KEY);
    return code;
  }

  function getRef() {
    if (!marketingPermitido()) return '';
    return primeiroClique();
  }

  function enviarVisita() {
    if (!marketingPermitido()) return;
    var code = primeiroClique();
    if (!code) return;
    if (safeGet(window.sessionStorage, SENT_KEY) === code) return;
    var d = decisaoConsentimento();
    try {
      fetch('/api/referral/track', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        keepalive: true,
        body: JSON.stringify({
          code: code,
          visitor_id: visitanteId(),
          consent_version: String((d && d.version) || 1)
        })
      }).then(function (res) {
        if (res && res.ok) safeSet(window.sessionStorage, SENT_KEY, code);
      }).catch(function () { /* tracking nunca bloqueia a página */ });
    } catch (e) { /* fetch indisponível */ }
  }

  function ativar() {
    if (!marketingPermitido()) return;
    enviarVisita();
  }

  /* Guarda o ref da URL apenas como PENDENTE (sem gravar visita) até
     existir consentimento de marketing. */
  var daUrl = codigoDaUrl();
  if (daUrl) safeSet(window.sessionStorage, PENDING_KEY, daUrl);

  window.CCReferral = {
    getRef: getRef,
    getVisitorId: visitanteId
  };

  if (window.CCCookieConsent && typeof window.CCCookieConsent.onChange === 'function') {
    window.CCCookieConsent.onChange(function (d) {
      if (!d || d.marketing !== true) {
        safeDel(window.sessionStorage, PENDING_KEY);
        return;
      }
      ativar();
    });
  } else {
    document.addEventListener('cc:consent', function (ev) {
      if (!ev.detail || ev.detail.marketing !== true) {
        safeDel(window.sessionStorage, PENDING_KEY);
        return;
      }
      ativar();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ativar);
  } else {
    ativar();
  }
})();
