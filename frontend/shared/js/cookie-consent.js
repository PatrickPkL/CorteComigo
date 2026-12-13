(function () {
  'use strict';

  if (window.__ccCookieConsentLoaded) return;
  window.__ccCookieConsentLoaded = true;

  var PIXEL_ID = '1698352805199270';
  var STORAGE_KEY = 'cc_cookie_consent_v1';
  var CONSENT_VERSION = 1;

  var bannerEl = null;
  var lastTrigger = null;
  var memoryDecision = null;
  var consentListeners = [];

  function safeGetItem(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }

  function safeSetItem(key, value) {
    try { window.localStorage.setItem(key, value); } catch (e) { /* sem persistência */ }
  }

  function readStoredDecision() {
    var raw = safeGetItem(STORAGE_KEY);
    if (!raw) return null;
    try {
      var data = JSON.parse(raw);
      if (!data || data.version !== CONSENT_VERSION || typeof data.marketing !== 'boolean') {
        return null;
      }
      return {
        version: data.version,
        marketing: data.marketing,
        timestamp: data.timestamp || null
      };
    } catch (e) {
      return null;
    }
  }

  function currentDecision() {
    return readStoredDecision() || memoryDecision;
  }

  function saveDecision(marketing) {
    memoryDecision = {
      version: CONSENT_VERSION,
      marketing: !!marketing,
      timestamp: new Date().toISOString()
    };
    safeSetItem(STORAGE_KEY, JSON.stringify(memoryDecision));
    emitDecision(memoryDecision);
  }

  function emitDecision(decision) {
    for (var i = 0; i < consentListeners.length; i++) {
      try { consentListeners[i](decision); } catch (e) { /* listener isolado */ }
    }
    try {
      document.dispatchEvent(new CustomEvent('cc:consent', { detail: decision }));
    } catch (e) { /* navegador sem CustomEvent */ }
  }

  function onChange(fn) {
    if (typeof fn !== 'function') return function () {};
    consentListeners.push(fn);
    var atual = currentDecision();
    if (atual) {
      setTimeout(function () { try { fn(atual); } catch (e) { /* listener isolado */ } }, 0);
    }
    return function () {
      var i = consentListeners.indexOf(fn);
      if (i >= 0) consentListeners.splice(i, 1);
    };
  }

  function deleteCookie(name) {
    var host = window.location.hostname;
    var domains = [null, host, '.' + host];
    var parts = host.split('.');
    for (var i = 1; i < parts.length - 1; i++) {
      domains.push('.' + parts.slice(i).join('.'));
    }

    var vistos = {};
    for (var j = 0; j < domains.length; j++) {
      var domain = domains[j];
      var chave = domain || '__host__';
      if (vistos[chave]) continue;
      vistos[chave] = true;
      var sufixo = domain ? '; domain=' + domain : '';
      document.cookie = name + '=; Max-Age=0; path=/' + sufixo + '; SameSite=Lax';
      document.cookie = name + '=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/' + sufixo + '; SameSite=Lax';
    }
  }

  function revokeMetaPixel() {
    if (typeof window.fbq === 'function') {
      try { window.fbq('consent', 'revoke'); } catch (e) { /* sem Pixel ativo */ }
    }
    deleteCookie('_fbp');
    deleteCookie('_fbc');
  }

  function loadMetaPixel() {
    if (window.__ccMetaPixelStarted) {
      if (typeof window.fbq === 'function') {
        try { window.fbq('consent', 'grant'); } catch (e) { /* sem Pixel ativo */ }
      }
      return;
    }
    window.__ccMetaPixelStarted = true;

    !function(f,b,e,v,n,t,s)
    {if(f.fbq)return;n=f.fbq=function(){n.callMethod?
    n.callMethod.apply(n,arguments):n.queue.push(arguments)};
    if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
    n.queue=[];t=b.createElement(e);t.async=!0;
    t.src=v;s=b.getElementsByTagName(e)[0];
    s.parentNode.insertBefore(t,s)}(window, document,'script',
    'https://connect.facebook.net/en_US/fbevents.js');

    fbq('consent', 'grant');
    fbq('init', PIXEL_ID);
    if (!window.__ccMetaPixelPageViewSent) {
      window.__ccMetaPixelPageViewSent = true;
      fbq('track', 'PageView');
    }
  }

  function updateStatus(decision) {
    var status = document.getElementById('cc-cookie-status');
    if (!status) return;
    if (!decision) {
      status.hidden = true;
      status.textContent = '';
      return;
    }
    status.hidden = false;
    status.textContent = decision.marketing
      ? 'Status atual: cookies de marketing aceitos.'
      : 'Status atual: cookies de marketing recusados.';
  }

  function hideBanner() {
    if (!bannerEl) return;
    bannerEl.classList.remove('cc-cookie-banner--open');
    setTimeout(function () {
      if (bannerEl && !bannerEl.classList.contains('cc-cookie-banner--open')) {
        bannerEl.hidden = true;
      }
    }, 240);

    var trigger = lastTrigger;
    lastTrigger = null;
    if (trigger && typeof trigger.focus === 'function') {
      try { trigger.focus(); } catch (e) { /* sem foco */ }
    }
  }

  function handleAction(action) {
    if (action === 'accept') {
      saveDecision(true);
      hideBanner();
      loadMetaPixel();
      return;
    }
    if (action === 'reject') {
      saveDecision(false);
      hideBanner();
      revokeMetaPixel();
    }
  }

  function findAction(target) {
    var el = target;
    while (el && el !== bannerEl) {
      if (el.getAttribute && el.getAttribute('data-cc-action')) {
        return el.getAttribute('data-cc-action');
      }
      el = el.parentNode;
    }
    return null;
  }

  function buildBanner() {
    var wrap = document.createElement('section');
    wrap.className = 'cc-cookie-banner';
    wrap.id = 'cc-cookie-banner';
    wrap.hidden = true;
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'false');
    wrap.setAttribute('aria-live', 'polite');
    wrap.setAttribute('aria-labelledby', 'cc-cookie-title');
    wrap.setAttribute('aria-describedby', 'cc-cookie-desc');
    wrap.innerHTML = [
      '<h2 class="cc-cookie-title" id="cc-cookie-title">Sua privacidade</h2>',
      '<p class="cc-cookie-status" id="cc-cookie-status" hidden></p>',
      '<p class="cc-cookie-text" id="cc-cookie-desc">Usamos cookies essenciais para o site funcionar. Com seu consentimento, usamos cookies de marketing (Meta Pixel) para medir e melhorar nossos anúncios. Você pode aceitar ou recusar; sua escolha fica salva e pode ser alterada depois.</p>',
      '<a class="cc-cookie-policy" href="/privacidade#cookies" target="_blank" rel="noopener">Política de Privacidade</a>',
      '<div class="cc-cookie-actions">',
      '  <button type="button" class="btn btn-outline cc-cookie-reject" data-cc-action="reject">Recusar</button>',
      '  <button type="button" class="btn btn-brass cc-cookie-accept" data-cc-action="accept">Aceitar</button>',
      '</div>'
    ].join('');

    wrap.addEventListener('click', function (ev) {
      var action = findAction(ev.target);
      if (action) handleAction(action);
    });

    document.body.appendChild(wrap);
    return wrap;
  }

  function showBanner(trigger) {
    lastTrigger = trigger || null;
    if (!bannerEl) bannerEl = buildBanner();
    updateStatus(currentDecision());
    bannerEl.hidden = false;
    requestAnimationFrame(function () {
      if (bannerEl) bannerEl.classList.add('cc-cookie-banner--open');
    });

    if (trigger) {
      var first = bannerEl.querySelector('[data-cc-action="reject"]');
      if (first) {
        setTimeout(function () {
          try { first.focus(); } catch (e) { /* sem foco */ }
        }, 30);
      }
    }
  }

  function applyDecision(decision) {
    if (!decision) {
      showBanner(null);
      return;
    }
    if (decision.marketing) loadMetaPixel();
    else revokeMetaPixel();
  }

  function bindPreferenceLinks() {
    var links = document.querySelectorAll('[data-cc-cookie-preferences]');
    for (var i = 0; i < links.length; i++) {
      links[i].addEventListener('click', function (ev) {
        ev.preventDefault();
        showBanner(this);
      });
    }
  }

  function onStorage(ev) {
    if (ev.key !== STORAGE_KEY) return;
    if (ev.newValue === null) memoryDecision = null;
    var decision = currentDecision();
    if (!decision) {
      showBanner(null);
      return;
    }
    if (decision.marketing) loadMetaPixel();
    else revokeMetaPixel();
    emitDecision(decision);
    if (bannerEl && !bannerEl.hidden) updateStatus(decision);
  }

  function init() {
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', init);
      return;
    }
    applyDecision(currentDecision());
    bindPreferenceLinks();
    window.addEventListener('storage', onStorage);
  }

  window.CCCookieConsent = {
    version: CONSENT_VERSION,
    getDecision: currentDecision,
    onChange: onChange
  };

  init();
})();
