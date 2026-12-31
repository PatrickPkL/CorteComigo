'use strict';
/* ============================================================
   Corte Comigo – server.js
   Servidor de desenvolvimento, sem dependências externas.

   POST /api/rpc  → dispatch direto para as funções do backend
   GET  /*        → arquivos estáticos de frontend/

   O token de sessão viaja no header "x-cc-token".
   ============================================================ */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { URL } = require('url');

/* Render/Neon não têm rota IPv6 — sem isso o envio de e-mail (Gmail)
   falha com "connect ENETUNREACH <ipv6>". Obriga IPv4 primeiro no DNS. */
try { require('dns').setDefaultResultOrder('ipv4first'); } catch (e) { /* Node antigo */ }

/* Carrega o .env da raiz (KEY=VALUE por linha) antes do boot —
   sem sobrescrever variáveis já definidas no ambiente */
(function carregarDotEnv() {
  try {
    const conteudo = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
    conteudo.split(/\r?\n/).forEach(linha => {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(linha);
      if (m && !(m[1] in process.env)) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    });
  } catch (e) { /* projeto sem .env — ok */ }
})();

/* ---- Segurança (fail-closed): sem DB_ENCRYPT_KEY o servidor NÃO sobe.
   A ausência da chave faria o crypt.js persistir PII (e-mails/telefones)
   em texto puro silenciosamente. Desative a proteção apenas em ambientes
   de demonstração com CC_CRYPT_INSECURE_PLAINTEXT=1 (default inseguro). ---- */
if (!String(process.env.DB_ENCRYPT_KEY || '').trim() &&
    !String(process.env.CC_CRYPT_INSECURE_PLAINTEXT || '').trim()) {
  console.error(
    '[SEGURANÇA][BOOT] DB_ENCRYPT_KEY não configurado. ' +
    'Sem a chave a aplicação falha fechada (não sobe) para nunca gravar ' +
    'dados sensíveis em claro. Defina DB_ENCRYPT_KEY no .env ' +
    'ou, APENAS em demo, CC_CRYPT_INSECURE_PLAINTEXT=1.'
  );
  escreverBootErro('DB_ENCRYPT_KEY não configurado no servidor Hostinger.', 'Defina DB_ENCRYPT_KEY nas variáveis de ambiente do app (hPanel -> Node.js -> Environment variables).');
  process.exit(1);
}

/* Guard de boot: se alguma etapa crítica falhar, escreve o MOTIVO em
   boot-error.log (raiz do projeto) para diagnóstico no painel do
   Hostinger, mesmo sem acesso aos logs do processo. */
function escreverBootErro(motivo, detalhe) {
  try {
    const corpo =
      '[' + new Date().toISOString() + '] ' + String(motivo || 'erro') +
      (detalhe ? '\n' + String(detalhe) : '') + '\n';
    fs.appendFileSync(path.join(__dirname, 'boot-error.log'), corpo, 'utf8');
    console.error('[boot][erro] ' + String(motivo || 'erro') + ' — detalhes em backend/boot-error.log');
  } catch (e) { /* diagnóstico não pode quebrar mais ainda */ }
}

/* Timeout em operações de boot que podem travar (ex.: conexão IPv6 que
   não responde): em vez de "inicializando..." para sempre, vira erro visível. */
function comTimeout(prom, ms, msg) {
  let t;
  const timer = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(msg || ('timeout de ' + ms + 'ms'))), ms);
  });
  return Promise.race([prom, timer]).finally(() => clearTimeout(t));
}

let MODULOS_BOOT = null;
try {
  MODULOS_BOOT = require('./backend/boot');
} catch (e) {
  /* Ex.: DATABASE_URL ausente lança dentro de backend/pool.js */
  escreverBootErro('Falha ao carregar o backend (require):', (e && (e.stack || e.message)) || e);
  process.exit(1);
}
const { API, Auth, Bot } = MODULOS_BOOT;
const HttpCtx = require('./backend/httpctx');
let _metrics = null;
try { _metrics = require('./backend/metrics'); } catch (e) { _metrics = null; }
function _aoFinalizarRequisicao() {
  if (_metrics) { try { _metrics.contarRequisicao(this.statusCode); } catch (e) { /* opcional */ } }
}

const PORTA = Number(process.env.PORT || 3000);
const RAIZ = path.join(__dirname, 'frontend');
const _LOGIN_HTML = path.normalize(path.join(RAIZ, 'admin', 'login.html'));

/* Rótulo do build no ar (ver /api/versao e o rodapé da tela de login). */
const VERSAO_BUILD = (() => {
  let deploy = null;
  try { deploy = fs.statSync(__filename).mtime.toISOString(); } catch (e) { /* sem mtime */ }
  const carimbo = { deploy };
  try {
    if (process.env.VERSAO_BUILD) {
      carimbo.versao = String(process.env.VERSAO_BUILD).slice(0, 40);
      return carimbo;
    }
    const head = fs.readFileSync(path.join(__dirname, '.git', 'HEAD'), 'utf8').trim();
    const m = head.match(/^ref:\s*(refs\/heads\/.+)$/);
    if (m) {
      carimbo.branch = m[1].replace('refs/heads/', '');
      try {
        carimbo.versao = fs.readFileSync(path.join(__dirname, '.git', m[1]), 'utf8').trim().slice(0, 7);
      } catch (e) {
        /* ref pode estar compactada em .git/packed-refs */
        const packed = fs.readFileSync(path.join(__dirname, '.git', 'packed-refs'), 'utf8');
        const linha = packed.split(/\r?\n/).find(l => l.endsWith(' ' + m[1]));
        if (linha) carimbo.versao = linha.split(' ')[0].slice(0, 7);
      }
    } else {
      carimbo.versao = head.slice(0, 7);
    }
  } catch (e) { /* .git não publicado no hosting */ }
  if (!carimbo.versao) carimbo.versao = 'sem-git';
  return carimbo;
})();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.map': 'application/json'
};

/* Cache dos arquivos estáticos (conteúdo, ETag e versões comprimidas) e
   cache curto de stat/resolução de rotas: evita um fs.statSync por hit sem
   atrasar mais que ~1s a troca de arquivo em desenvolvimento. */
const _staticCache = new Map();
const STATIC_CACHE_MAX = _envInt('CC_STATIC_CACHE_MAX', 600, 10, 10000);
const STATIC_STAT_TTL_MS = _envInt('CC_STATIC_STAT_MS', 1000, 0, 60000);
const _staticStatCache = new Map();
const _MAPA_LIMPO = {
  '/catalogo': '/public/catalogo.html',
  '/salao': '/public/salao-publico.html',
  '/perfil': '/public/perfil.html',
  '/login': '/admin/login.html',
  '/privacidade': '/public/privacidade.html',
  '/termos': '/public/termos.html',
  '/lgpd': '/public/lgpd.html',
  '/painel': '/admin/index.html',
  '/agendamentos': '/admin/agendamentos.html',
  '/clientes': '/admin/clientes.html',
  '/servicos': '/admin/servicos.html',
  '/profissionais': '/admin/profissionais.html',
  '/horarios': '/admin/horarios.html',
  '/funcionarios': '/admin/funcionarios.html',
  '/relatorios': '/admin/relatorios.html',
  '/assinatura': '/admin/assinatura.html',
  '/configuracoes': '/admin/configuracoes.html',
  '/suporte': '/admin/suporte.html',
  '/relatorios-unica': '/admin/relatorios-unica.html'
};
function _dentroDaRaiz(alvo) {
  return alvo === RAIZ || alvo.startsWith(RAIZ + path.sep);
}
function _statCacheado(arquivo) {
  const agora = Date.now();
  const emCache = _staticStatCache.get(arquivo);
  if (emCache && STATIC_STAT_TTL_MS > 0 && (agora - emCache.ts) < STATIC_STAT_TTL_MS) return emCache;
  let info;
  try {
    const st = fs.statSync(arquivo);
    info = { ts: agora, ok: true, isDir: st.isDirectory(), mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size };
  } catch (e) {
    info = { ts: agora, ok: false };
  }
  if (_staticStatCache.size >= 5000) _staticStatCache.clear();
  _staticStatCache.set(arquivo, info);
  return info;
}

/* Cabeçalhos de segurança aplicados a TODAS as respostas (RNF-14) */
function headersPadrao(extra) {
  const base = {
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-XSS-Protection': '1; mode=block',
    'X-DNS-Prefetch-Control': 'off',
    'X-Download-Options': 'noopen',
    'X-Permitted-Cross-Domain-Policies': 'none',
    'Origin-Agent-Cluster': '?1',
    /* same-origin-allow-popups mantém o popup do login Google (GSI)
       funcionando; scripts/iframes de outros sites não falam com a aba. */
    'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    'Strict-Transport-Security': 'max-age=31536000',
    /* Meta Pixel (cookie-consent.js) só carrega depois do consentimento de
       marketing; os domínios dele ficam explicitamente allowlisted para não
       quebrar a campanha. Se o Pixel deixar de existir, remova-os.
       Google Identity Services (login.html) exige apenas os endpoints
       oficiais /gsi/ (client, iframe, style e connect). */
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self' https://connect.facebook.net https://accounts.google.com/gsi/client; " +
      "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style; img-src 'self' data: blob: https:; " +
      "font-src 'self' data:; connect-src 'self' https://connect.facebook.net https://www.facebook.com https://accounts.google.com/gsi/; " +
      "frame-src 'self' https://accounts.google.com/gsi/; " +
      "object-src 'none'; script-src-attr 'none'; " +
      "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; upgrade-insecure-requests"
  };
  return Object.assign(base, extra || {});
}

/* Aplica os cabeçalhos em toda requisição ANTES do roteamento. Antes
   headersPadrao() só era chamado em 3 respostas (boot e /magic-link) e
   páginas, assets, JSON e redirects saíam sem CSP/XFO/nosniff/HSTS —
   o que anulava a proteção na prática. writeHead() com um header de
   mesmo nome (ex.: _BOOT_CSP) continua sobrescrevendo o valor daqui. */
function aplicarHeadersPadrao(res) {
  const h = headersPadrao();
  for (const k of Object.keys(h)) res.setHeader(k, h[k]);
}

/* ---------------- compressão (gzip/brotli) ---------------- */

/* Nível/qualidade configuráveis. O padrão antigo (brotli qualidade 11,
   gzip nível 9) gastava ~14 ms de CPU por resposta de ~7 KB e travava o
   event loop sob concorrência. Qualidade 4 no brotli / nível 6 no gzip
   entrega praticamente o mesmo tamanho em ~0,05 ms. */
function _envInt(nome, padrao, min, max) {
  const n = parseInt(process.env[nome], 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : padrao;
}
const BR_QUALITY = _envInt('CC_BROTLI_QUALITY', 4, 0, 11);
const GZ_LEVEL = _envInt('CC_GZIP_LEVEL', 6, 0, 9);
const _brOpcoes = {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: BR_QUALITY,
    [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT
  }
};

/* Negocia a codificação com o navegador. Prefere brotli; cai para gzip. */
function codificacaoAceita(req) {
  const h = String((req && req.headers && req.headers['accept-encoding']) || '').toLowerCase();
  if (/(^|[\s,])br([\s,;]|$)/.test(h)) return 'br';
  if (/(^|[\s,])gzip([\s,;]|$)/.test(h)) return 'gzip';
  return null;
}

function comprimirBuffer(buf, codificacao) {
  if (codificacao === 'br') return zlib.brotliCompressSync(buf, _brOpcoes);
  return zlib.gzipSync(buf, { level: GZ_LEVEL });
}

function json(res, status, obj, extraHeaders) {
  const corpo = Buffer.from(JSON.stringify(obj), 'utf8');
  /* Respostas pequenas não compensam o custo de comprimir. */
  const codificacao = corpo.length >= 1024 ? codificacaoAceita(res.req) : null;
  const headers = Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Vary': 'Accept-Encoding'
  }, extraHeaders || {});
  let saida = corpo;
  if (codificacao) {
    saida = comprimirBuffer(corpo, codificacao);
    headers['Content-Encoding'] = codificacao;
  }
  headers['Content-Length'] = saida.length;
  res.writeHead(status, headers);
  res.end(saida);
}

/* ---------------- cache de respostas RPC públicas ----------------
   As leituras públicas (catálogo, página do salão, busca, disponibilidade)
   são idênticas para todos os usuários. Antes cada requisição executava a
   regra de negócio, fazia JSON.stringify e comprimia (brotli/gzip) de novo.
   Aqui guardamos o corpo já serializado + ETag e as versões comprimidas
   sob demanda, indexados por método+args e pela revisão dos dados públicos
   (DB.revDados()). Qualquer escrita que mude dados públicos zera o cache
   na hora; TTL curto cobre dados dependentes do relógio (disponibilidade).
   Nada específico de sessão/usuário entra neste cache. */
const _RPC_CACHE_PUBLICO = new Map([
  ['listarLojasPublicas', 60000],
  ['getLoja', 60000],
  ['paginaPublica', 60000],
  ['buscar', 60000],
  ['lojasProximas', 60000],
  ['sugestoes', 60000],
  ['servicosPublicos', 60000],
  ['profissionaisDaLoja', 60000],
  ['servicosDaLoja', 60000],
  ['horariosDaLoja', 60000],
  ['galeriaDaLoja', 60000],
  ['reviewsDaLoja', 60000],
  ['listarPlanos', 60000],
  ['modoGratuito', 60000],
  ['disponibilidade', 15000],
  ['verificarHorarioLivre', 15000],
  ['profissionalParaSlot', 15000]
]);
const RPC_CACHE_MAX_ENTRADAS = _envInt('CC_RPC_CACHE_MAX_ENTRADAS', 400, 10, 10000);
const RPC_CACHE_MAX_BYTES = _envInt('CC_RPC_CACHE_MAX_MB', 16, 1, 512) * 1024 * 1024;
const RPC_CACHE_MAX_CORPO = _envInt('CC_RPC_CACHE_MAX_BODY_KB', 512, 16, 4096) * 1024;
const _rpcCache = { rev: -1, dados: new Map(), bytes: 0 };

function _rpcCacheAtualizar() {
  const db = global.DB;
  const rev = (db && typeof db.revDados === 'function') ? db.revDados()
    : ((db && typeof db.rev === 'function') ? db.rev() : 0);
  if (rev !== _rpcCache.rev) {
    _rpcCache.rev = rev;
    _rpcCache.dados.clear();
    _rpcCache.bytes = 0;
  }
  return rev;
}

function _rpcCacheTamanhoEntrada(ent) {
  return ent.raw.length + (ent.br ? ent.br.length : 0) + (ent.gzip ? ent.gzip.length : 0);
}

function _rpcCacheRemover(chave) {
  const ent = _rpcCache.dados.get(chave);
  if (!ent) return;
  _rpcCache.dados.delete(chave);
  _rpcCache.bytes -= _rpcCacheTamanhoEntrada(ent);
  if (_rpcCache.bytes < 0) _rpcCache.bytes = 0;
}

function _rpcCacheObter(chave, agora, ttl) {
  const ent = _rpcCache.dados.get(chave);
  if (!ent) return null;
  if ((agora - ent.ts) >= ttl) { _rpcCacheRemover(chave); return null; }
  return ent;
}

function _rpcCacheGuardar(chave, valor, rev) {
  if (rev !== _rpcCache.rev) return null;
  const raw = Buffer.from(JSON.stringify({ ok: true, data: valor === undefined ? null : valor }), 'utf8');
  if (raw.length > RPC_CACHE_MAX_CORPO || raw.length > RPC_CACHE_MAX_BYTES) return null;
  const ent = {
    ts: Date.now(),
    raw: raw,
    etag: '"' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 20) + '"',
    br: null,
    gzip: null
  };
  _rpcCacheRemover(chave);
  while (_rpcCache.dados.size >= RPC_CACHE_MAX_ENTRADAS ||
         (_rpcCache.bytes + raw.length) > RPC_CACHE_MAX_BYTES) {
    const maisAntiga = _rpcCache.dados.keys().next().value;
    if (maisAntiga === undefined) break;
    _rpcCacheRemover(maisAntiga);
  }
  if ((_rpcCache.bytes + raw.length) > RPC_CACHE_MAX_BYTES) return null;
  _rpcCache.dados.set(chave, ent);
  _rpcCache.bytes += raw.length;
  return ent;
}

function _rpcCacheComprimir(ent, codificacao) {
  if (codificacao === 'br') {
    if (!ent.br) {
      const buf = comprimirBuffer(ent.raw, 'br');
      if ((_rpcCache.bytes + buf.length) <= RPC_CACHE_MAX_BYTES) { ent.br = buf; _rpcCache.bytes += buf.length; }
      else return buf;
    }
    return ent.br;
  }
  if (!ent.gzip) {
    const buf = comprimirBuffer(ent.raw, 'gzip');
    if ((_rpcCache.bytes + buf.length) <= RPC_CACHE_MAX_BYTES) { ent.gzip = buf; _rpcCache.bytes += buf.length; }
    else return buf;
  }
  return ent.gzip;
}

function _responderRpcCache(req, res, ent, cacheControl) {
  const cache = cacheControl || 'no-store';
  const ifNoneMatch = req.headers['if-none-match'];
  if (ifNoneMatch && _etagConfere(ifNoneMatch, ent.etag)) {
    res.writeHead(304, { 'ETag': ent.etag, 'Cache-Control': cache, 'Vary': 'Accept-Encoding' });
    return res.end();
  }
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cache,
    'Vary': 'Accept-Encoding',
    'ETag': ent.etag
  };
  const codificacao = ent.raw.length >= 1024 ? codificacaoAceita(req) : null;
  let corpo = ent.raw;
  if (codificacao) {
    corpo = _rpcCacheComprimir(ent, codificacao);
    headers['Content-Encoding'] = codificacao;
  }
  headers['Content-Length'] = corpo.length;
  res.writeHead(200, headers);
  res.end(corpo);
}

// [SEGURANÇA] Helper para mascarar e-mail em logs
function mascararEmail(e) {
  const [u, d] = String(e || '').split('@');
  return (u && u[0] ? u[0] : '') + '***@' + (d || '');
}

/* ---------------- rate-limit ---------------- */
const _rateMap = new Map();
const RATE_WINDOW_MS = _envInt('CC_RATE_WINDOW_MS', 60000, 1000, 3600000);
const RATE_MAX = _envInt('CC_RATE_MAX', 1200, 10, 10000000);

/* [SEGURANÇA] Limite específico do chat público (widget): o teto global
   de 1200/min por IP permitia flood de mensagens, consumo da cota do
   Gemini e de e-mails ao atendente sem autenticação. */
const _chatRate = new Map();
const CHAT_RATE_WINDOW_MS = 5 * 60 * 1000;
const CHAT_ENVIAR_MAX = 20;
const CHAT_BUSCAR_MAX = 60;

/* [SEGURANÇA] Limite por IP mais rígido para métodos de autenticação que
   fazem scrypt/bcrypt síncrono ou enviam e-mail (requestCode, loginComSenha,
   redefinições etc.). O teto global de 1200/min permitia DoS de CPU/event
   loop e abuso de envio de e-mail trocando a identidade a cada chamada. */
const _authRate = new Map();
const AUTH_RATE_WINDOW_MS = 10 * 60 * 1000;
const AUTH_RATE_MAX = _envInt('CC_AUTH_RATE_MAX', 100, 10, 100000);
const _AUTH_RATE_METHODS = new Set([
  'requestCode', 'reenviarCodigo', 'reenviarCodigoIdentidade', 'verifyCode',
  'loginComSenha', 'recuperarAcesso', 'solicitarRedefinicaoSenha',
  'redefinirSenha', 'redefinirSenhaComCodigo', 'loginDependente',
  'criarContaDependente', 'loginComGoogle'
]);

/* Atrás do proxy (Render) o remoteAddress é o IP do proxy, compartilhado
   por todos os clientes — o teto viraria global e estouraria com o polling
   do painel. Resolve o IP real do cliente via X-Forwarded-For (primeiro
   hop) quando presente. */
/* [SEGURANÇA] X-Forwarded-For só é confiável atrás de um proxy que o
   sobrescreve. Aceitar o header unconditionally deixava qualquer cliente
   forjar o IP e zerar o rate-limit por IP a cada requisição. Só usamos o
   header quando TRUST_PROXY=1 (configurado em ambientes com proxy). */
const _confiaProxy = process.env.TRUST_PROXY === '1';

function ipDoRequest(req) {
  if (_confiaProxy) {
    const fwd = req.headers && req.headers['x-forwarded-for'];
    if (fwd) {
      const primeiro = String(fwd).split(',')[0].trim();
      if (primeiro) return primeiro;
    }
  }
  return req.socket.remoteAddress || '0.0.0.0';
}

/* Limpa os rate/burte-force maps periodicamente: registros fora da janela
   não voltam mais a ser consultados (_rateMap acumulava um IP por cliente
   ao dia). Roda a cada 10 min — nunca afeta contadores de requisições
   ativas (esses são consultados e renovados continuamente). */
setInterval(() => {
  const agora = Date.now();
  for (const [ip, rec] of _rateMap) {
    if (agora >= rec.reset) _rateMap.delete(ip);
  }
  for (const [k, rec] of _failedAuth) {
    const janelaExpirada = agora >= (rec.windowStart + AUTH_FAIL_WINDOW_MS);
    const bloqueioExpirado = agora >= rec.blockedUntil;
    if (rec.count === 0 || (janelaExpirada && bloqueioExpirado)) _failedAuth.delete(k);
  }
  for (const [k, rec] of _failedAuthByIdent) {
    if (agora >= rec.blockedUntil) _failedAuthByIdent.delete(k);
  }
  for (const [k, rec] of _saLoginFalhas) {
    if (agora >= rec.bloqueioAte && agora >= (rec.janelaInicio + SA_LOGIN_JANELA_MS)) _saLoginFalhas.delete(k);
  }
}, 10 * 60 * 1000);

/* ---------------- auth-brute-force ---------------- */
const _failedAuth = new Map();
const AUTH_FAIL_MAX = 5;
const AUTH_FAIL_WINDOW_MS = 15 * 60 * 1000;
const AUTH_BLOCK_MS = 15 * 60 * 1000;

// [SEGURANÇA] Rate-limit por identidade (e-mail/CPF) além de IP
const _failedAuthByIdent = new Map();
const AUTH_FAIL_MAX_IDENT = 10;
const AUTH_BLOCK_MS_IDENT = 30 * 60 * 1000; // 30 minutos

/* [SEGURANÇA] Força bruta no login do super-admin (rota REST própria, fora
   do rate-limit do /api/rpc). bcrypt.compareSync é síncrono: sem limite,
   tentativas repetidas também travavam o event loop. */
const _saLoginFalhas = new Map();
const SA_LOGIN_MAX_TENTATIVAS = 5;
const SA_LOGIN_BLOQUEIO_MS = 15 * 60 * 1000;
const SA_LOGIN_JANELA_MS = 15 * 60 * 1000;

/* Métodos RPC que exigem sessão válida (segunda camada de defesa) */
const _authRequired = new Set([
  'criarAgendamento', 'listarAgendamentos', 'atualizarAgendamento',
  'excluirAgendamento', 'meusAgendamentos', 'getAgendamento',
  'listarClientes', 'getCliente', 'criarCliente', 'atualizarCliente', 'agendamentosDoCliente',
  'dashboardStats', 'exportarCSV', 'gerarRelatorio', 'gerarRelatorioDiario',
  'minhaLoja', 'atualizarLoja', 'excluirLoja',
  'criarServico', 'atualizarServico', 'excluirServico',
  'criarProfissional', 'atualizarProfissional', 'desativarProfissional',
  'profissionaisDaLojaAdmin',
  'meuCodigoEmpresa', 'listarDependentes', 'criarDependente', 'excluirDependente',
  'vincularDependente', 'sairDeDependente', 'desvincularDependente', 'desvincularMinhaConta',
  'salvarHorariosLoja', 'atualizarLinhaHorario',
  'listarExcecoes', 'criarExcecao', 'excluirExcecao',
  'minhaAssinatura', 'acessoLiberado', 'trocarPlano', 'cancelarAssinatura',
  'minhasNotificacoes', 'naoLidasCount', 'marcarNotificacaoLida', 'marcarTodasLidas',
  'mePerfil', 'atualizarMe', 'atualizarPreferencias', 'excluirMinhaConta',
  'exportarMeusDados', 'revogarConsentimento', 'solicitarExclusao',
  /* enviarSolicitacaoLGPD NÃO exige sessão: a página /lgpd é pública e
     é justamente o canal para quem NÃO tem conta exercer o direito de
     acesso (art. 18 LGPD). Exigir login deixava o formulário público
     retornando 401 para quem mais precisa dele. O limite por IP e a
     validação de campos no backend continuam valendo. */
  'meusLogsDeAcesso', 'logoutTodosDispositivos',
  'alterarSenha',
  'gerarCodigoExclusao', 'confirmarExclusao',
  'alternarFavorito', 'meusFavoritos',
  'criarTicket', 'ticketsDoSalao',
  'reembolsoDisponivel', 'solicitarReembolso', 'meusReembolsos', 'confirmarEnvioGmail',
  'definirLogo', 'definirCapa',
  'adicionarGaleria', 'removerGaleria',
  'gerarLembretesAmanha', 'gerarLembretesPendentes',
  'ativarTrial', 'assinarComTrial',
  'criarCobrancaPlano', 'statusCobranca', 'listarMinhasCobrancas',
  'confirmarCobrancaDemo', 'simularCobranca',
  'estornarArrependimento',
  'criarReview', 'minhasReviews',
  'denunciarPerfil', 'minhasDenuncias',
  'bloquearCliente', 'desbloquearCliente', 'clienteBloqueado',
  'logout'
]);

/* ---------------- RPC ---------------- */

/* Allowlist do RPC: apenas métodos PROPRIEDADES PRÓPRIAS do API/Auth
   (nunca herdadas do protótipo — elimina `constructor`, `__proto__`
   etc.). Bloqueia ainda internos e todo o super-admin, que tem rotas
   REST próprias com needAuth() + rate-limit. */
const _RPC_BLOQUEADOS = new Set([
  'err', '_auditLog', 'processarEventoWebhook',
  'agendamentoPublico',
  /* [SEGURANÇA] plumbing interno (payments.js usa via window.API); não é
     chamado pelo frontend e expunha plano/assinatura de qualquer loja. */
  'planoEfetivo',
  /* [SEGURANÇA] dispara o lote global de lembretes (e-mails para todos os
     salões). É chamado só pelo job interno do servidor (__CC_INTERNAL) e
     pelo painel, que continua funcionando com o job de 30 min — não pode
     ficar exposto no RPC público. */
  'gerarLembretesAmanha',
  'definirModoGratuito',
  'superAdminLogin', 'superAdminAuth', 'superAdminLogout',
  'saListarLojas', 'saListarUsuarios', 'saBuscarContaPorEmail', 'saAtualizarConta', 'saDetalheLoja',
  'saAtualizarPlano', 'saExcluirLoja', 'saDashboard', 'saRelatorios',
  'saTickets', 'saResponderTicket',
  'saListarReembolsos', 'saMarcarReembolsoRealizado', 'saOcultarReembolso',
  'saListarDenuncias', 'saResolverDenuncia',
  'saListarPlanos', 'saAtualizarPrecosPlano', 'saCriarPlano', 'saEditarPlano', 'saExcluirPlano',
  'saObterConfig', 'saDefinirSiteGratis', 'saDefinirTrial',
  'saListarLinks', 'saCriarLink', 'saEditarLink', 'saExcluirLink', 'saResultadosLink',
  'saMarcarComissaoPaga', 'saPagarComissoesLink',
  'saSituacao', 'saLogs',
  'definirModoTrial'
]);
/* Métodos de Auth (backend/auth.js) que NÃO exigem sessão. */
const _RPC_AUTH_PUBLICOS = new Set([
  'requestCode', 'reenviarCodigo', 'reenviarCodigoIdentidade', 'verifyCode',
  'recuperarAcesso', 'logout', 'loginComSenha', 'loginComGoogle',
  'solicitarRedefinicaoSenha', 'redefinirSenha', 'redefinirSenhaComCodigo'
]);
/* Métodos cujo payload traz um código de 6 dígitos: passam pelo mesmo
   guarda de força bruta por IP/identidade (bloqueio e contagem de falhas). */
const _metodosComCodigo = new Set(['verifyCode', 'redefinirSenhaComCodigo']);
/* Métodos de Auth que EXIGEM sessão válida (também em _authRequired). */
const _RPC_AUTH_COM_SESSAO = new Set([
  'alterarSenha'
]);
const _RPC_API = new Set();
Object.keys(API).forEach(nome => {
  if (_RPC_BLOQUEADOS.has(nome)) return;
  if (nome.charCodeAt(0) === 95) return; // _-prefixo = interno
  if (!Object.prototype.hasOwnProperty.call(API, nome)) return;
  if (typeof API[nome] !== 'function') return;
  _RPC_API.add(nome);
});

/* ---- Invariante de segurança (fail-closed): nenhum método
   administrativo/super-admin pode vazar para o RPC público. Se isso
   acontecer, o servidor NÃO sobe — impede regressões silenciosas. ---- */
for (const nome of _RPC_API) {
  if (/^sa[A-Z]/.test(nome) || /^superAdmin[A-Z]/.test(nome)) {
    throw new Error(
      '[SEGURANÇA][BOOT] Método restrito exposto no RPC público: ' + nome +
      '. Adicione-o a _RPC_BLOQUEADOS ou remova da exportação do API.'
    );
  }
}

/* Invariante de segurança (fail-closed): todo método de Auth allowlisted
   precisa existir de fato em backend/auth.js. Sem isso, um nome errado
   (ou um método removido do Auth) cai no `fn = null` e responde 401
   "Sessão expirada" — foi exatamente o que quebrou o login por senha
   (loginComSenha fora da allowlist). */
for (const nome of [..._RPC_AUTH_PUBLICOS, ..._RPC_AUTH_COM_SESSAO]) {
  if (typeof Auth[nome] !== 'function') {
    throw new Error(
      '[SEGURANÇA][BOOT] Método de Auth allowlisted não existe: ' + nome +
      '. Remova da allowlist ou restaure em backend/auth.js.'
    );
  }
}

/* Métodos públicos do Bot (atendente + chat do site) expostos via RPC.
   Mesmo critério da allowlist de API: nenhum `_`-prefixo, nenhum interno.
   Bot atendente e chats do painel saíram do RPC: são super-admin agora
   (rotas REST /api/super-admin/*). Só restam os 2 públicos do widget. */
const _RPC_BOT = new Set(['chatEnviar', 'chatBuscar']);

/* Rejeita chaves perigosas em payloads aninhados (defesa em
   profundidade contra prototype pollution via dados mesclados). */
function sanitizarParams(v, profundidade) {
  if (profundidade > 12) return undefined;
  if (Array.isArray(v)) {
    return v.map(x => sanitizarParams(x, profundidade + 1))
            .filter(x => x !== undefined);
  }
  if (v && typeof v === 'object' && v.constructor === Object) {
    const limpo = {};
    for (const chave of Object.keys(v)) {
      if (chave === '__proto__' || chave === 'prototype' || chave === 'constructor') continue;
      limpo[chave] = sanitizarParams(v[chave], profundidade + 1);
    }
    return limpo;
  }
  return v;
}

/* Identidade usada no rate-limit por identidade.
   Métodos cujo 1º argumento é a própria identidade (verifyCode,
   recuperarAcesso, reenviarCodigo) recebem uma STRING — ler
   args[0].email desses retornava sempre undefined e o limite por
   identidade nunca era aplicado, sobrando só o contador global por IP. */
function extrairIdentidade(args) {
  const a0 = Array.isArray(args) ? args[0] : null;
  if (typeof a0 === 'string' && a0.trim()) return a0.trim();
  if (a0 && typeof a0 === 'object') {
    return a0.email || a0.ident || a0.cpf || a0.login || a0.phone || null;
  }
  return null;
}

function handleRpc(req, res) {
  /* rate-limit por IP */
  const ip = ipDoRequest(req);
  const now = Date.now();
  const rec = _rateMap.get(ip);
  if (rec && now < rec.reset) {
    rec.count++;
    if (rec.count > RATE_MAX) {
      const retryAfter = Math.ceil((rec.reset - now) / 1000);
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(retryAfter) });
      return res.end(JSON.stringify({ ok: false, error: 'Muitas requisições. Aguarde ' + retryAfter + 's.' }));
    }
  } else {
    _rateMap.set(ip, { count: 1, reset: now + RATE_WINDOW_MS });
  }

  const chunks = [];
  let totalBytes = 0;
  let corpoGrande = false;
  req.on('data', c => {
    if (corpoGrande) return;
    totalBytes += c.length;
    // [SEGURANÇA] Reduzido de 2MB para 500KB — galeria envia 1 foto por chamada
    if (totalBytes > 500 * 1024) { corpoGrande = true; chunks.length = 0; req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    if (corpoGrande) return;
    let metodo;
    let args;
    try {
      const corpo = Buffer.concat(chunks, totalBytes).toString('utf8');
      ({ method: metodo, args } = JSON.parse(corpo || '{}'));
    } catch (e) {
      return json(res, 400, { ok: false, error: 'JSON inválido.' });
    }
    if (!metodo) {
      return json(res, 400, { ok: false, error: 'Requisição inválida.' });
    }
/* Allowlist estrita: só métodos próprios e aprovados. Métodos
       inexistentes/não permitidos respondem 401 idêntico ao de sessão
       inválida — impede enumeração de métodos pelo erro. A allowlist
       cobre API, métodos públicos de Auth e o Bot (chat + painel). */
    let fn = null;
    if (_RPC_API.has(metodo) && typeof API[metodo] === 'function') {
      fn = API[metodo];
    } else if ((_RPC_AUTH_PUBLICOS.has(metodo) || _RPC_AUTH_COM_SESSAO.has(metodo)) && typeof Auth[metodo] === 'function') {
      fn = Auth[metodo];
    } else if (_RPC_BOT.has(metodo) && typeof Bot[metodo] === 'function') {
      fn = Bot[metodo];
    }

    /* método inexistente/não permitido: responde 401 idêntico ao de
       sessão inválida — sem enumeração e sem vazar dados (fail-closed) */
    if (!fn) {
      return json(res, 401, { ok: false, error: 'Sessão expirada. Faça login novamente.' });
    }

    /* [SEGURANÇA] rate-limit específico do chat público por IP */
    if (_RPC_BOT.has(metodo)) {
      const agoraChat = Date.now();
      const recChat = _chatRate.get(ip);
      const limiteChat = metodo === 'chatEnviar' ? CHAT_ENVIAR_MAX : CHAT_BUSCAR_MAX;
      if (!recChat || agoraChat >= recChat.reset) {
        _chatRate.set(ip, { count: 1, reset: agoraChat + CHAT_RATE_WINDOW_MS });
      } else {
        recChat.count++;
        if (recChat.count > limiteChat) {
          const retryAfter = Math.ceil((recChat.reset - agoraChat) / 1000);
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(retryAfter) });
          return res.end(JSON.stringify({ ok: false, status: 429, error: 'Muitas mensagens. Aguarde ' + retryAfter + 's.' }));
        }
      }
      if (_chatRate.size > 5000) {
        for (const [k, r] of _chatRate) if (agoraChat >= r.reset) _chatRate.delete(k);
      }
    }

    /* [SEGURANÇA] rate-limit por IP para métodos de autenticação caros */
    if (_AUTH_RATE_METHODS.has(metodo)) {
      const agoraAuth = Date.now();
      const recAuth = _authRate.get(ip);
      if (!recAuth || agoraAuth >= recAuth.reset) {
        _authRate.set(ip, { count: 1, reset: agoraAuth + AUTH_RATE_WINDOW_MS });
      } else {
        recAuth.count++;
        if (recAuth.count > AUTH_RATE_MAX) {
          const retryAfter = Math.ceil((recAuth.reset - agoraAuth) / 1000);
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(retryAfter) });
          return res.end(JSON.stringify({ ok: false, status: 429, error: 'Muitas tentativas. Aguarde ' + Math.ceil(retryAfter / 60) + ' min.' }));
        }
      }
      if (_authRate.size > 5000) {
        for (const [k, r] of _authRate) if (agoraAuth >= r.reset) _authRate.delete(k);
      }
    }

    /* argumentos: apenas array; qualquer outra forma é rejeitada.
       Sanitiza __proto__/prototype/constructor em payloads aninhados. */
    const argList = Array.isArray(args) ? args.map(a => sanitizarParams(a, 0)) : [];

    // [SEGURANÇA] Rate-limit por identidade (e-mail/telefone/login) além do IP
    const ident = extrairIdentidade(args);
    if (ident) {
      const identKey = 'ident:' + String(ident).toLowerCase().trim();
      const recIdent = _failedAuthByIdent.get(identKey);
      if (recIdent && Date.now() < recIdent.blockedUntil) {
        return json(res, 429, { ok: false, error: 'Muitas tentativas. Aguarde ' +
          Math.ceil((recIdent.blockedUntil - Date.now()) / 60000) + ' min.' });
      }
    }

    /* segunda camada: métodos autenticados exigem token válido */
    const tokenReq = req.headers['x-cc-token'] || null;
    if (_authRequired.has(metodo)) {
      if (!tokenReq) {
        return json(res, 401, { ok: false, error: 'Sessão expirada. Faça login novamente.' });
      }
      let u = null;
      try { u = HttpCtx.rodar({ token: tokenReq, http: true, ip: ip }, () => Auth.usuarioAtual()); }
      catch (e) { u = null; }
      if (!u) {
        return json(res, 401, { ok: false, error: 'Sessão expirada. Faça login novamente.' });
      }
    }

    const ts = new Date().toISOString();
    // [SEGURANÇA] Nunca logar tokens, e-mails, telefones ou payloads de request

    /* brute-force guard para métodos com código de 6 dígitos */
    if (_metodosComCodigo.has(metodo)) {
      const rec = _failedAuth.get(ip);
      if (rec && Date.now() < rec.blockedUntil) {
        const retryAfter = Math.ceil((rec.blockedUntil - Date.now()) / 1000);
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(retryAfter) });
        return res.end(JSON.stringify({ ok: false, status: 429, error: 'Muitas tentativas. Aguarde ' + retryAfter + 's.' }));
      }
    }

    return HttpCtx.rodar({ token: tokenReq, http: true, ip: ip }, () => {
    /* Cache de leitura pública: resposta idêntica para todos os usuários. */
    const ttlCache = _RPC_CACHE_PUBLICO.get(metodo) || 0;
    let chaveCache = null;
    let revCache = -1;
    if (ttlCache > 0) {
      revCache = _rpcCacheAtualizar();
      const agoraCache = Date.now();
      chaveCache = metodo + '\0' + JSON.stringify(argList);
      const ent = _rpcCacheObter(chaveCache, agoraCache, ttlCache);
      if (ent) return _responderRpcCache(req, res, ent);
    }

    try {
      const revAntes = (global.DB && typeof global.DB.rev === 'function') ? global.DB.rev() : null;
      /* Write-through: se o método alterou o espelho (DB.salvar() sobe rev),
         a resposta 200 só sai depois de DB.flush() confirmar a gravação no
         PostgreSQL. Sem escrita no método, nada é aguardado (custo zero). */
      const confirmarEscrita = (valor) => {
        if (_metodosComCodigo.has(metodo)) _failedAuth.delete(ip);
        const escreveu = revAntes !== null && global.DB.rev() !== revAntes;
        const responderOk = () => json(res, 200, { ok: true, data: valor === undefined ? null : valor });
        if (!escreveu) return responderOk();
        return global.DB.flush({ timeoutMs: 5000 }).then(r => {
          if (r && r.ok === false) {
            console.error('[rpc][sync] escrita não persistida', ts, 'method=' + metodo,
              'erros=' + JSON.stringify((r && r.erros) || []));
            return json(res, 503, { ok: false, status: 503, error: 'Não foi possível salvar sua alteração com segurança. Tente novamente.' });
          }
          return responderOk();
        }).catch(e => {
          console.error('[rpc][sync] falha no flush', metodo, e && e.message);
          return json(res, 503, { ok: false, status: 503, error: 'Não foi possível salvar sua alteração com segurança. Tente novamente.' });
        });
      };
      const dados = fn.apply(null, argList);
      /* função assíncrona: resolve a resposta fora daqui — sem isso,
         uma Promise rejeitada seria serializada como {} com status 200 */
      if (dados && typeof dados.then === 'function') {
        return void dados
          .then(
            valor => {
              return confirmarEscrita(valor);
            },
            e => {
              const st = (e && e.status) || 500;
              if (_metodosComCodigo.has(metodo) && st >= 400 && st < 500) {
                const prev = _failedAuth.get(ip) || { count: 0, blockedUntil: 0 };
                prev.count++;
                if (prev.count >= AUTH_FAIL_MAX) {
                  prev.blockedUntil = Date.now() + AUTH_BLOCK_MS;
                }
                prev.windowStart = prev.windowStart || Date.now();
                if (Date.now() - prev.windowStart > AUTH_FAIL_WINDOW_MS) {
                  prev.count = 1;
                  prev.windowStart = Date.now();
                  prev.blockedUntil = 0;
                }
                _failedAuth.set(ip, prev);
                // [SEGURANÇA] Incrementa tbm por identidade (e-mail/CPF)
                if (ident && _metodosComCodigo.has(metodo)) {
                  const identKey = 'ident:' + String(ident).toLowerCase().trim();
                  const recIdent = _failedAuthByIdent.get(identKey) || { count: 0, blockedUntil: 0 };
                  recIdent.count++;
                  if (recIdent.count >= AUTH_FAIL_MAX_IDENT) {
                    recIdent.blockedUntil = Date.now() + AUTH_BLOCK_MS_IDENT;
                  }
                  _failedAuthByIdent.set(identKey, recIdent);
                }
              }
              // [SEGURANÇA] Nunca logar tokens, e-mails, telefones ou payloads de request
              if (st >= 500) console.error('[rpc][ERR]', ts, 'method=' + metodo, 'ip=' + ip, 'status=' + st, 'args=[REDACTED]', e);
              json(res, st, Object.assign({ ok: false, status: st, error: (e && e.error) || 'Erro interno.' },
                (e && e.code) ? { code: e.code } : null));
            });
      }
      if (_metodosComCodigo.has(metodo)) _failedAuth.delete(ip);
      const escreveuSync = revAntes !== null && global.DB.rev() !== revAntes;
      if (!escreveuSync) {
        const valor = dados === undefined ? null : dados;
        if (chaveCache && revCache === _rpcCacheAtualizar()) {
          const ent = _rpcCacheGuardar(chaveCache, valor, revCache);
          if (ent) return _responderRpcCache(req, res, ent);
        }
        return json(res, 200, { ok: true, data: valor });
      }
      return void global.DB.flush({ timeoutMs: 5000 }).then(r => {
        if (r && r.ok === false) {
          console.error('[rpc][sync] escrita não persistida', ts, 'method=' + metodo,
            'erros=' + JSON.stringify((r && r.erros) || []));
          json(res, 503, { ok: false, status: 503, error: 'Não foi possível salvar sua alteração com segurança. Tente novamente.' });
        } else {
          json(res, 200, { ok: true, data: dados === undefined ? null : dados });
        }
      }).catch(e => {
        console.error('[rpc][sync] falha no flush', e && e.message);
        json(res, 503, { ok: false, status: 503, error: 'Não foi possível salvar sua alteração com segurança. Tente novamente.' });
      });
    } catch (e) {
      const status = (e && e.status) || 500;
      if (_metodosComCodigo.has(metodo) && status >= 400 && status < 500) {
        const prev = _failedAuth.get(ip) || { count: 0, blockedUntil: 0 };
        prev.count++;
        if (prev.count >= AUTH_FAIL_MAX) {
          prev.blockedUntil = Date.now() + AUTH_BLOCK_MS;
        }
        prev.windowStart = prev.windowStart || Date.now();
        if (Date.now() - prev.windowStart > AUTH_FAIL_WINDOW_MS) {
          prev.count = 1;
          prev.windowStart = Date.now();
          prev.blockedUntil = 0;
        }
        _failedAuth.set(ip, prev);
        // [SEGURANÇA] Incrementa tambem por identidade (e-mail/CPF)
        if (ident && _metodosComCodigo.has(metodo)) {
          const identKey = 'ident:' + String(ident).toLowerCase().trim();
          const recIdent = _failedAuthByIdent.get(identKey) || { count: 0, blockedUntil: 0 };
          recIdent.count++;
          if (recIdent.count >= AUTH_FAIL_MAX_IDENT) {
            recIdent.blockedUntil = Date.now() + AUTH_BLOCK_MS_IDENT;
          }
          _failedAuthByIdent.set(identKey, recIdent);
        }
      }
      // [SEGURANÇA] Nunca logar tokens, e-mails, telefones ou payloads de request
      if (status >= 500) console.error('[rpc][ERR]', ts, 'method=' + metodo, 'ip=' + ip, 'status=' + status, 'args=[REDACTED]', e);
      return json(res, status, Object.assign({ ok: false, status, error: (e && e.error) || 'Erro interno.' },
        (e && e.code) ? { code: e.code } : null));
    }
    });
  });
}

/* ---------------- GET /api/public/* ----------------
   Atalhos GET para as leituras públicas que o catálogo, a página do salão e
   a home já tentam buscar de forma assíncrona antes de cair no RPC síncrono.
   Reutilizam os mesmos métodos da allowlist pública e o MESMO cache/ETag do
   RPC (chave método+args): nenhum dado de sessão/usuário entra aqui. */
const _PUBLIC_GET = {
  '/api/public/busca': function (u) {
    return { metodo: 'buscar', args: [_objetoParamsPublico(u,
      ['type', 'q', 'city', 'uf', 'min_rating', 'limit', 'page', 'sort'])] };
  },
  '/api/public/servicos': function () {
    return { metodo: 'servicosPublicos', args: [] };
  },
  '/api/public/sugestoes': function (u) {
    return { metodo: 'sugestoes', args: [String(u.searchParams.get('q') || '').slice(0, 120)] };
  },
  '/api/public/proximas': function (u) {
    return { metodo: 'lojasProximas', args: [_objetoParamsPublico(u,
      ['lat', 'lng', 'raio', 'servico', 'cidade', 'precoMax'])] };
  },
  '/api/public/salao': function (u) {
    return { metodo: 'paginaPublica', args: [String(u.searchParams.get('id') || '').slice(0, 120)] };
  },
  '/api/public/planos': function () {
    return { metodo: 'listarPlanos', args: [] };
  }
};

function _objetoParamsPublico(url, chaves) {
  const o = {};
  chaves.forEach(function (nome) {
    const v = url.searchParams.get(nome);
    if (v !== null && v !== '') o[nome] = String(v).slice(0, 200);
  });
  return o;
}

function _aplicarRateLimitPublico(req, res) {
  const ip = ipDoRequest(req);
  const now = Date.now();
  const rec = _rateMap.get(ip);
  if (rec && now < rec.reset) {
    rec.count++;
    if (rec.count > RATE_MAX) {
      const retryAfter = Math.ceil((rec.reset - now) / 1000);
      json(res, 429, { ok: false, error: 'Muitas requisições. Aguarde ' + retryAfter + 's.' },
        { 'Retry-After': String(retryAfter), 'Cache-Control': 'no-store' });
      return false;
    }
  } else {
    _rateMap.set(ip, { count: 1, reset: now + RATE_WINDOW_MS });
  }
  return true;
}

function handlePublicGet(req, res, pathname, url) {
  const cacheNoStore = { 'Cache-Control': 'no-store' };
  const rota = _PUBLIC_GET[pathname];
  if (!rota) return json(res, 404, { ok: false, error: 'Não encontrado.' }, cacheNoStore);
  if (!_aplicarRateLimitPublico(req, res)) return;

  const pedido = rota(url);
  const metodo = pedido.metodo;
  const fn = API[metodo];
  if (!_RPC_CACHE_PUBLICO.has(metodo) || !_RPC_API.has(metodo) ||
      _authRequired.has(metodo) || typeof fn !== 'function') {
    return json(res, 404, { ok: false, error: 'Não encontrado.' }, cacheNoStore);
  }
  const argList = (pedido.args || []).map(function (a) { return sanitizarParams(a, 0); });
  const cacheControl = 'public, max-age=30';

  function responderErro(e) {
    const status = (e && e.status) || 500;
    if (status >= 500) console.error('[public][ERR]', metodo, e && (e.message || e));
    return json(res, status, {
      ok: false, status: status, error: (e && e.error) || 'Erro interno.'
    }, cacheNoStore);
  }

  return HttpCtx.rodar({ token: null, http: true, ip: ipDoRequest(req) }, function () {
    try {
      const ttl = _RPC_CACHE_PUBLICO.get(metodo) || 0;
      let chave = null;
      let rev = -1;
      if (ttl > 0) {
        rev = _rpcCacheAtualizar();
        chave = metodo + '\0' + JSON.stringify(argList);
        const ent = _rpcCacheObter(chave, Date.now(), ttl);
        if (ent) return _responderRpcCache(req, res, ent, cacheControl);
      }
      const valor = fn.apply(null, argList);
      if (valor && typeof valor.then === 'function') {
        return void valor.then(function (v) {
          if (chave && rev === _rpcCacheAtualizar()) {
            const ent = _rpcCacheGuardar(chave, v, rev);
            if (ent) return _responderRpcCache(req, res, ent, cacheControl);
          }
          json(res, 200, { ok: true, data: v === undefined ? null : v }, { 'Cache-Control': cacheControl });
        }, responderErro);
      }
      if (chave && rev === _rpcCacheAtualizar()) {
        const ent = _rpcCacheGuardar(chave, valor, rev);
        if (ent) return _responderRpcCache(req, res, ent, cacheControl);
      }
      return json(res, 200, { ok: true, data: valor === undefined ? null : valor },
        { 'Cache-Control': cacheControl });
    } catch (e) {
      return responderErro(e);
    }
  });
}

/* ---------------- super-admin routes ---------------- */

function handleSuperAdmin(req, res, pathname, url) {
  const sub = pathname.replace('/api/super-admin/', '');
  const parts = sub.split('/').filter(Boolean);
  const rota = parts[0] || '';
  const idParam = parts[1] || null;

  const authHeader = req.headers['authorization'] || req.headers['x-super-admin-token'] || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  let sessaoSa = null;

  function readBody() {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', c => { body += c; if (body.length > 2e6) req.destroy(); });
      req.on('end', () => {
        try { resolve(body ? JSON.parse(body) : {}); }
        catch (e) { reject(new Error('JSON inválido.')); }
      });
    });
  }

  function needAuth() {
    if (!token) { json(res, 401, { ok: false, error: 'Token ausente.' }); return false; }
    try { sessaoSa = API.superAdminAuth(token); }
    catch (e) { json(res, 401, { ok: false, error: (e && e.error) || 'Não autorizado.' }); return false; }
    return true;
  }

  /* POST /api/super-admin/login — sem auth (com bloqueio por força bruta) */
  if (rota === 'login' && req.method === 'POST') {
    const ipLogin = ipDoRequest(req);
    const falhaSa = _saLoginFalhas.get(ipLogin);
    if (falhaSa && Date.now() < falhaSa.bloqueioAte) {
      const minSa = Math.ceil((falhaSa.bloqueioAte - Date.now()) / 60000);
      json(res, 429, { ok: false, error: 'Muitas tentativas. Aguarde ' + minSa + ' min para tentar novamente.' });
      return;
    }
    return readBody().then(dados => {
      try {
        const r = API.superAdminLogin(dados);
        _saLoginFalhas.delete(ipLogin);
        json(res, 200, { ok: true, data: r });
      } catch (e) {
        const st = (e && e.status) || 400;
        if (st === 401) {
          const agora = Date.now();
          const rec = _saLoginFalhas.get(ipLogin) || { conta: 0, janelaInicio: agora, bloqueioAte: 0 };
          if (agora - rec.janelaInicio > SA_LOGIN_JANELA_MS) {
            rec.conta = 0; rec.janelaInicio = agora; rec.bloqueioAte = 0;
          }
          rec.conta++;
          if (rec.conta >= SA_LOGIN_MAX_TENTATIVAS) {
            rec.bloqueioAte = agora + SA_LOGIN_BLOQUEIO_MS;
            _saLoginFalhas.set(ipLogin, rec);
            const minSa = Math.ceil(SA_LOGIN_BLOQUEIO_MS / 60000);
            return json(res, 429, { ok: false, error: 'Muitas tentativas. Aguarde ' + minSa + ' min para tentar novamente.' });
          }
          _saLoginFalhas.set(ipLogin, rec);
        }
        json(res, st, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' });
      }
    }).catch(e => json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }));
  }

  /* rotas autenticadas abaixo */
  if (!needAuth()) return;

  /* POST /api/super-admin/logout */
  if (rota === 'logout' && req.method === 'POST') {
    try { const r = API.superAdminLogout(token); json(res, 200, { ok: true, data: r }); }
    catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* GET/POST /api/super-admin/links */
  if (rota === 'links' && !idParam && req.method === 'GET') {
    try { json(res, 200, { ok: true, data: API.saListarLinks() }); }
    catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }
  if (rota === 'links' && !idParam && req.method === 'POST') {
    return readBody().then(dados => {
      json(res, 201, { ok: true, data: API.saCriarLink(dados) });
    }).catch(e => json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }));
  }

  /* PUT /api/super-admin/link/:id */
  if (rota === 'link' && idParam && parts[2] === undefined && req.method === 'PUT') {
    return readBody().then(dados => {
      json(res, 200, { ok: true, data: API.saEditarLink(idParam, dados) });
    }).catch(e => json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }));
  }

  /* DELETE /api/super-admin/link/:id — exclui o link definitivamente */
  if (rota === 'link' && idParam && parts[2] === undefined && req.method === 'DELETE') {
    try { json(res, 200, { ok: true, data: API.saExcluirLink(idParam) }); }
    catch (e) { json(res, (e && e.status) || 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* GET /api/super-admin/link/:id/resultados */
  if (rota === 'link' && idParam && parts[2] === 'resultados' && req.method === 'GET') {
    try { json(res, 200, { ok: true, data: API.saResultadosLink(idParam) }); }
    catch (e) { json(res, (e && e.status) || 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* PUT /api/super-admin/comissao/:id — marca uma comissão como paga */
  if (rota === 'comissao' && idParam && req.method === 'PUT') {
    try {
      const r = API.saMarcarComissaoPaga(idParam, sessaoSa && sessaoSa.email);
      json(res, 200, { ok: true, data: r });
    } catch (e) {
      json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' });
    }
    return;
  }

  /* POST /api/super-admin/link/:id/comissoes/pagar — paga todas as pendentes */
  if (rota === 'link' && idParam && parts[2] === 'comissoes' && parts[3] === 'pagar' && req.method === 'POST') {
    try {
      const r = API.saPagarComissoesLink(idParam, sessaoSa && sessaoSa.email);
      json(res, 200, { ok: true, data: r });
    } catch (e) {
      json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' });
    }
    return;
  }

  /* GET /api/super-admin/dashboard */
  if (rota === 'dashboard' && req.method === 'GET') {
    try { const r = API.saDashboard(); json(res, 200, { ok: true, data: r }); }
    catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* GET /api/super-admin/relatorios */
  if (rota === 'relatorios' && req.method === 'GET') {
    try { const r = API.saRelatorios(); json(res, 200, { ok: true, data: r }); }
    catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* GET /api/super-admin/config — configurações globais da plataforma */
  if (rota === 'config' && !idParam && req.method === 'GET') {
    try { const r = API.saObterConfig(); json(res, 200, { ok: true, data: r }); }
    catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* PUT /api/super-admin/config — liga/desliga modo grátis do site e trial */
  if (rota === 'config' && !idParam && req.method === 'PUT') {
    return readBody().then(dados => {
      if (typeof dados.site_gratis !== 'undefined') API.saDefinirSiteGratis(dados.site_gratis);
      if (typeof dados.trial_10dias !== 'undefined') API.saDefinirTrial(dados.trial_10dias);
      const r = API.saObterConfig();
      json(res, 200, { ok: true, data: r });
    }).catch(e => json(res, 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }));
  }

  /* POST /api/super-admin/reload-config — relê do PostgreSQL as tabelas de
     configuração (plans, platform_settings e free_access/desconto de users)
     sem reiniciar o app. O mesmo acontece automaticamente a cada
     CC_CONFIG_RELOAD_MS (padrão 20s). */
  if (rota === 'reload-config' && !idParam && req.method === 'POST') {
    return void (async () => {
      try {
        if (!global.DB || typeof global.DB.recarregarConfig !== 'function') {
          json(res, 500, { ok: false, error: 'Recarga de configuração não disponível.' });
          return;
        }
        const r = await global.DB.recarregarConfig();
        json(res, r && r.ok ? 200 : 503, { ok: !!(r && r.ok), data: r });
      } catch (e) {
        json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' });
      }
    })();
  }

  /* GET /api/super-admin/planos — planos e preços */
  if (rota === 'planos' && !idParam && req.method === 'GET') {
    try { const r = API.saListarPlanos(); json(res, 200, { ok: true, data: r }); }
    catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* PUT /api/super-admin/plano/:id/precos — atualiza preços do plano */
  if (rota === 'plano' && idParam && parts[2] === 'precos' && req.method === 'PUT') {
    return readBody().then(dados => {
      const r = API.saAtualizarPrecosPlano(idParam, dados);
      json(res, 200, { ok: true, data: r });
    }).catch(e => json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }));
  }

  /* POST /api/super-admin/planos — cria plano (CRUD de planos) */
  if (rota === 'planos' && !idParam && req.method === 'POST') {
    return readBody().then(dados => {
      const r = API.saCriarPlano(dados);
      json(res, 201, { ok: true, data: r });
    }).catch(e => json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }));
  }

  /* PUT /api/super-admin/plano/:id — edita dados do plano (CRUD) */
  if (rota === 'plano' && idParam && parts[2] === undefined && req.method === 'PUT') {
    return readBody().then(dados => {
      const r = API.saEditarPlano(idParam, dados);
      json(res, 200, { ok: true, data: r });
    }).catch(e => json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }));
  }
  
  /* DELETE /api/super-admin/plano/:id — exclui plano (se não estiver em uso) */
  if (rota === 'plano' && idParam && parts[2] === undefined && req.method === 'DELETE') {
    try { const r = API.saExcluirPlano(idParam); json(res, 200, { ok: true, data: r }); }
    catch (e) { json(res, (e && e.status) || 409, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* GET /api/super-admin/lojas */
  if (rota === 'lojas' && req.method === 'GET' && !idParam) {
    try { const r = API.saListarLojas(); json(res, 200, { ok: true, data: r }); }
    catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* GET /api/super-admin/usuarios */
  if (rota === 'usuarios' && req.method === 'GET') {
    try { const r = API.saListarUsuarios(); json(res, 200, { ok: true, data: r }); }
    catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* GET /api/super-admin/conta?email=... */
  if (rota === 'conta' && !idParam && req.method === 'GET') {
    try {
      const r = API.saBuscarContaPorEmail(url.searchParams.get('email') || '');
      json(res, 200, { ok: true, data: r });
    } catch (e) {
      json(res, (e && e.status) || 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' });
    }
    return;
  }

  /* PUT /api/super-admin/conta/:id */
  if (rota === 'conta' && idParam && req.method === 'PUT') {
    return readBody().then(dados => {
      const r = API.saAtualizarConta(idParam, dados);
      json(res, 200, { ok: true, data: r });
    }).catch(e => json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }));
  }

  /* GET /api/super-admin/loja/:id */
  if (rota === 'loja' && idParam && parts[2] === undefined && req.method === 'GET') {
    try { const r = API.saDetalheLoja(idParam); json(res, 200, { ok: true, data: r }); }
    catch (e) { json(res, (e && e.status) || 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* PUT /api/super-admin/loja/:id/plan */
  if (rota === 'loja' && idParam && parts[2] === 'plan' && req.method === 'PUT') {
    return readBody().then(dados => {
      const r = API.saAtualizarPlano(idParam, dados);
      json(res, 200, { ok: true, data: r });
    }).catch(e => json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }));
  }

  /* DELETE /api/super-admin/loja/:id */
  if (rota === 'loja' && idParam && parts[2] === undefined && req.method === 'DELETE') {
    try { const r = API.saExcluirLoja(idParam); json(res, 200, { ok: true, data: r }); }
    catch (e) { json(res, (e && e.status) || 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* GET /api/super-admin/tickets?status=... */
  if (rota === 'tickets' && req.method === 'GET') {
    try {
      var qs = new URL(url, 'http://localhost').searchParams;
      var r = API.saTickets({ status: qs.get('status') || 'todos' });
      json(res, 200, { ok: true, data: r });
    } catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* PUT /api/super-admin/ticket/:id — responde/atualiza status */
  if (rota === 'ticket' && idParam && req.method === 'PUT') {
    return readBody().then(dados => {
      const r = API.saResponderTicket(idParam, dados);
      json(res, 200, { ok: true, data: r });
    }).catch(e => json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }));
  }

  /* GET /api/super-admin/reembolsos?status=EM_ANALISE|REEMBOLSADO|todos
     PENDENTE_GMAIL nunca aparece aqui: o filtro de status o mantém
     oculto enquanto o barbeiro não confirma o envio do e-mail. */
  if (rota === 'reembolsos' && !idParam && req.method === 'GET') {
    try {
      var qsReb = new URL(url, 'http://localhost').searchParams;
      var rReb = API.saListarReembolsos({ status: qsReb.get('status') || 'todos' });
      json(res, 200, { ok: true, data: rReb });
    } catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* PUT /api/super-admin/reembolso/:id — marca como realizado e dispara
     a notificação de sucesso para o barbeiro */
  if (rota === 'reembolso' && idParam && parts[2] === undefined && req.method === 'PUT') {
    return readBody().then(dados => {
      const r = API.saMarcarReembolsoRealizado(idParam, dados);
      json(res, 200, { ok: true, data: r });
    }).catch(e => json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }));
  }

  /* DELETE /api/super-admin/reembolso/:id — soft delete de VISUALIZAÇÃO.
     Despite o verbo HTTP, a linha NÃO é removida: a API só grava
     visible_to_admin = false (trilha de auditoria preservada). */
  if (rota === 'reembolso' && idParam && parts[2] === undefined && req.method === 'DELETE') {
    try { const r = API.saOcultarReembolso(idParam); json(res, 200, { ok: true, data: r }); }
    catch (e) { json(res, (e && e.status) || 404, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* GET /api/super-admin/denuncias?status=...&tipo=... */
  if (rota === 'denuncias' && req.method === 'GET') {
    try {
      var qs = new URL(url, 'http://localhost').searchParams;
      var r = API.saListarDenuncias({
        status: qs.get('status') || 'todos',
        tipo: qs.get('tipo') || 'todos'
      });
      json(res, 200, { ok: true, data: r });
    } catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* PUT /api/super-admin/denuncia/:id — atualiza status/nota */
  if (rota === 'denuncia' && idParam && req.method === 'PUT') {
    return readBody().then(dados => {
      const r = API.saResolverDenuncia(idParam, dados);
      json(res, 200, { ok: true, data: r });
    }).catch(e => json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }));
  }

  /* ---------------- bot atendente + chats (super-admin) ---------------- */

  /* GET /api/super-admin/bot — config atual */
  if (rota === 'bot' && !idParam && req.method === 'GET') {
    return void Promise.resolve().then(function() { return Bot.saBotConfig(); })
      .then(function(r) { json(res, 200, { ok: true, data: r }); })
      .catch(function(e) { json(res, (e && e.status) || 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); });
  }

  /* PUT /api/super-admin/bot — salva config */
  if (rota === 'bot' && !idParam && req.method === 'PUT') {
    return readBody().then(function(dados) { return Bot.saBotSalvar(dados); })
      .then(function(r) { json(res, 200, { ok: true, data: r }); })
      .catch(function(e) { json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); });
  }

  /* POST /api/super-admin/bot/verificar — testa a config (sem salvar) */
  if (rota === 'bot' && idParam === 'verificar' && req.method === 'POST') {
    return readBody().then(function(dados) { return Bot.saBotVerificar(dados); })
      .then(function(r) { json(res, 200, { ok: true, data: r }); })
      .catch(function(e) { json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); });
  }

  /* POST /api/super-admin/bot/testar — dispara processamento manual */
  if (rota === 'bot' && idParam === 'testar' && req.method === 'POST') {
    return readBody().then(function(dados) { return Bot.saBotTestar(dados); })
      .then(function(r) { json(res, 200, { ok: true, data: r }); })
      .catch(function(e) { json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); });
  }

  /* GET /api/super-admin/bot/historico */
  if (rota === 'bot' && idParam === 'historico' && req.method === 'GET') {
    return void Promise.resolve().then(function() { return Bot.saBotHistorico(); })
      .then(function(r) { json(res, 200, { ok: true, data: r }); })
      .catch(function(e) { json(res, (e && e.status) || 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); });
  }

  /* DELETE /api/super-admin/bot/historico */
  if (rota === 'bot' && idParam === 'historico' && req.method === 'DELETE') {
    return void Promise.resolve().then(function() { return Bot.saBotLimparHistorico(); })
      .then(function(r) { json(res, 200, { ok: true, data: r }); })
      .catch(function(e) { json(res, (e && e.status) || 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); });
  }

  /* GET /api/super-admin/chats */
  if (rota === 'chats' && !idParam && req.method === 'GET') {
    return void Promise.resolve().then(function() { return Bot.saChatsListar(); })
      .then(function(r) { json(res, 200, { ok: true, data: r }); })
      .catch(function(e) { json(res, (e && e.status) || 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); });
  }

  /* POST /api/super-admin/chats/:id/responder */
  if (rota === 'chats' && idParam && parts[2] === 'responder' && req.method === 'POST') {
    return readBody().then(function(dados) { return Bot.saChatsResponder(idParam, dados.texto); })
      .then(function(r) { json(res, 200, { ok: true, data: r }); })
      .catch(function(e) { json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); });
  }

  /* GET /api/super-admin/situacao */
  if (rota === 'situacao' && !idParam && req.method === 'GET') {
    try { const r = API.saSituacao(); json(res, 200, { ok: true, data: r }); }
    catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  /* GET /api/super-admin/logs?tipo=erro&horas=24 */
  if (rota === 'logs' && !idParam && req.method === 'GET') {
    try {
      const qsLogs = new URL(url, 'http://localhost').searchParams;
      const tipo = qsLogs.get('tipo') || 'erro';
      const horasBrutas = parseInt(qsLogs.get('horas') || '24', 10);
      const horas = (isFinite(horasBrutas) && horasBrutas > 0) ? Math.min(horasBrutas, 24 * 365) : 24;
      const r = API.saLogs(tipo, horas);
      json(res, 200, { ok: true, data: r });
    } catch (e) { json(res, 500, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' }); }
    return;
  }

  json(res, 404, { ok: false, error: 'Rota super-admin não encontrada.' });
}

/* ---------------- webhook Mercado Pago ---------------- */

/* Chave secreta do webhook (gerada no painel do Mercado Pago, em
   Webhooks/Notificações). É um segredo — nunca exponha em painel ou log. */
function chaveWebhookMP() {
  return String(process.env.MERCADOPAGO_WEBHOOK_SECRET || '').trim();
}

/* Valida a assinatura oficial do Mercado Pago.
   Header x-signature: "ts=<ts>,v1=<hmac>"; header x-request-id.
   Manifesto: "id:<data.id>;request-id:<x-request-id>;ts:<ts>;"
   assinado em HMAC-SHA256 hex com a chave secreta. */
function assinaturaMPValida(req, dataId) {
  try {
    const chave = chaveWebhookMP();
    const xSig = req.headers['x-signature'];
    const xReqId = req.headers['x-request-id'];
    if (!chave || !xSig || !xReqId) return false;
    let ts = '', v1 = '';
    String(xSig).split(',').forEach(parte => {
      const i = parte.indexOf('=');
      if (i < 0) return;
      const k = parte.slice(0, i).trim();
      const val = parte.slice(i + 1).trim();
      if (k === 'ts') ts = val;
      else if (k === 'v1') v1 = val;
    });
    if (!ts || !v1) return false;
    const id = String(dataId == null ? '' : dataId).toLowerCase();
    const manifest = 'id:' + id + ';request-id:' + xReqId + ';ts:' + ts + ';';
    const esperada = crypto.createHmac('sha256', chave).update(manifest).digest('hex');
    const a = Buffer.from(esperada);
    const b = Buffer.from(String(v1));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { return false; }
}

/* Anti-replay: o ts da assinatura precisa recair numa janela curta de
   tempo. Sem isso, um payload capturado em trânsito pode ser reenviado. */
const WEBHOOK_TOLERANCIA_MS = 5 * 60 * 1000;
function tsAssinaturaValido(req) {
  try {
    const xSig = req.headers['x-signature'];
    if (!xSig) return false;
    let ts = '';
    String(xSig).split(',').forEach(parte => {
      const i = parte.indexOf('=');
      if (i >= 0 && parte.slice(0, i).trim() === 'ts') ts = parte.slice(i + 1).trim();
    });
    const seg = Number(ts);
    if (!Number.isFinite(seg) || seg <= 0) return false;
    const ms = seg > 1e12 ? seg : seg * 1000;
    return Math.abs(Date.now() - ms) <= WEBHOOK_TOLERANCIA_MS;
  } catch (e) { return false; }
}

/* ---------------- indicação (público) ---------------- */

const _referralRate = new Map();
const REFERRAL_RATE_MAX = 30;
const REFERRAL_RATE_WINDOW = 60 * 1000;

function handleReferralTrack(req, res) {
  const ip = ipDoRequest(req);
  const now = Date.now();
  const rec = _referralRate.get(ip);
  if (rec && now < rec.reset) {
    rec.count++;
    if (rec.count > REFERRAL_RATE_MAX) {
      return json(res, 429, { ok: false, error: 'Muitas requisições.' });
    }
  } else {
    _referralRate.set(ip, { count: 1, reset: now + REFERRAL_RATE_WINDOW });
  }

  let body = '';
  req.on('data', c => {
    body += c;
    if (body.length > 8 * 1024) req.destroy();
  });
  req.on('end', () => {
    try {
      const dados = body ? JSON.parse(body) : {};
      const r = API._registrarVisitaIndicacao(dados);
      json(res, 200, { ok: true, data: r });
    } catch (e) {
      json(res, (e && e.status) || 400, { ok: false, error: (e && (e.error || e.message)) || 'Erro.' });
    }
  });
  req.on('error', () => { try { res.destroy(); } catch (e) {} });
}

function handleWebhookMercadoPago(req, res, url) {
  let corpo = '';
  let estourou = false;
  req.on('data', c => {
    corpo += c;
    if (corpo.length > 256 * 1024) { estourou = true; req.destroy(); }
  });
  req.on('error', () => { /* cliente abortou */ });
  req.on('end', async () => {
    if (estourou) return;
    /* [SEGURANÇA] FAIL-CLOSED. Sem a chave secreta configurada o webhook
       responde 503 e NENHUM evento é processado — a ativação continua
       funcionando pelo polling da tela Assinatura. */
    if (!chaveWebhookMP()) {
      console.error('[webhook] MERCADOPAGO_WEBHOOK_SECRET não configurado — webhook rejeitado (fail-closed).');
      return json(res, 503, { ok: false, error: 'Webhook não configurado.' });
    }
    let ev;
    try { ev = JSON.parse(corpo || '{}'); }
    catch (e) { return json(res, 400, { ok: false, error: 'JSON inválido.' }); }

    /* O id do pagamento pode vir no corpo (data.id) ou na query string. */
    const dataId = (ev && ev.data && ev.data.id != null)
      ? ev.data.id
      : (url.searchParams.get('data.id') || url.searchParams.get('id') || '');

    if (!assinaturaMPValida(req, dataId)) {
      console.warn('[webhook] assinatura x-signature inválida — rejeitado.');
      return json(res, 401, { ok: false, error: 'Unauthorized' });
    }
    if (!tsAssinaturaValido(req)) {
      console.warn('[webhook] ts da assinatura fora da janela — rejeitado (anti-replay).');
      return json(res, 400, { ok: false, error: 'Evento expirado.' });
    }
    try {
      const r = await Promise.resolve(API.processarEventoWebhook(ev));
      // [SEGURANÇA] Não logar dados do evento (podem conter PII)
      console.log('[webhook] type=' + ((ev && (ev.type || ev.topic)) || '?') + ' ok=' + !r.ignored);
      return json(res, 200, { ok: true, data: r });
    } catch (e) {
      console.error('[webhook]', e);
      /* 500 faz o Mercado Pago retentar — o processamento é idempotente */
      return json(res, 500, { ok: false, error: 'Falha ao processar evento.' });
    }
  });
}

/* ---------------- estáticos ---------------- */

function servirEstatico(req, res, pathname) {
  let caminho;
  try { caminho = decodeURIComponent(pathname); }
  catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('400 — caminho inválido.');
  }
  if (caminho === '/' || caminho === '/index.html') {
    caminho = '/public/telainicial.html';
  } else if (_MAPA_LIMPO[caminho]) {
    caminho = _MAPA_LIMPO[caminho];
  } else if (caminho.startsWith('/') && caminho.endsWith('.html')) {
    const naRaiz = path.normalize(path.join(RAIZ, caminho));
    const noPublic = path.normalize(path.join(RAIZ, 'public' + caminho));
    if (!(_dentroDaRaiz(naRaiz) && _statCacheado(naRaiz).ok) &&
        _dentroDaRaiz(noPublic) && _statCacheado(noPublic).ok) {
      caminho = '/public' + caminho;
    }
  }

  const alvo = path.normalize(path.join(RAIZ, caminho));
  if (!_dentroDaRaiz(alvo)) {
    res.writeHead(403);
    return res.end('Proibido');
  }

  let arquivo = alvo;
  let st = _statCacheado(alvo);
  if (!st.ok) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 — não encontrado: ' + caminho);
  }
  if (st.isDir) {
    const index = path.join(alvo, 'index.html');
    /* Pasta sem index (ex.: /public/, gerado por link relativo em página
       com <base href="/public/">) vai para a tela inicial em vez de
       responder um 404 cru no meio do site. */
    if (!_statCacheado(index).ok) {
      res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
      return res.end();
    }
    arquivo = index;
    st = _statCacheado(index);
    if (!st.ok) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 — não encontrado: ' + caminho);
    }
  }

  /* [SEGURANÇA/COMPAT] O Google Identity Services (GSI) recusa o iframe do
     botão (HTTP 400) quando a página do login não envia Referer. Mantemos
     'no-referrer' no restante do site e, somente nesta página, enviamos a
     origem (sem caminho/query) via strict-origin-when-cross-origin. */
  if (arquivo === _LOGIN_HTML) {
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  }

  const ext = path.extname(arquivo).toLowerCase();
  const tipo = MIME[ext] || 'application/octet-stream';

  /* Cache em memória do arquivo + ETag + versões comprimidas (br/gzip).
     Antes cada requisição fazia readFile + SHA1 + brotli qualidade 11 de
     novo (~14 ms de CPU por asset). O cache é validado por mtime/tamanho,
     então alterações em disco continuam aparecendo sem reiniciar. */
  let item = _staticCache.get(arquivo);
  if (!item || item.mtimeMs !== st.mtimeMs || item.size !== st.size || item.ctimeMs !== st.ctimeMs) {
    let dados;
    try {
      dados = fs.readFileSync(arquivo);
    } catch (e) {
      _staticStatCache.delete(arquivo);
      _staticCache.delete(arquivo);
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 — não encontrado: ' + caminho);
    }
    item = {
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      buf: dados,
      /* ETag pelo conteúdo: permite 304 (não rebaixa o arquivo) e cache
         com revalidação — sem risco de servir versão velha após deploy. */
      etag: '"' + crypto.createHash('sha1').update(dados).digest('hex').slice(0, 20) + '"',
      tipo: tipo,
      comprimivel: /^(text\/|application\/(json|javascript|xml))/.test(tipo) || ext === '.svg',
      br: null,
      gzip: null
    };
    if (_staticCache.size >= STATIC_CACHE_MAX) {
      const maisAntigo = _staticCache.keys().next().value;
      if (maisAntigo !== undefined) _staticCache.delete(maisAntigo);
    }
    _staticCache.set(arquivo, item);
  }

  const ehHtml = ext === '.html';
  /* HTML sempre revalida; assets ficam 5 min no navegador e depois
     revalidam por ETag (304 barato). Janela curta evita asset velho
     logo após um deploy. */
  const cacheControl = ehHtml ? 'no-cache' : 'public, max-age=300, must-revalidate';

  const ifNoneMatch = req.headers['if-none-match'];
  if (ifNoneMatch && _etagConfere(ifNoneMatch, item.etag)) {
    res.writeHead(304, { 'ETag': item.etag, 'Cache-Control': cacheControl, 'Vary': 'Accept-Encoding' });
    return res.end();
  }

  const headers = {
    'Content-Type': item.tipo,
    'ETag': item.etag,
    'Cache-Control': cacheControl,
    'Vary': 'Accept-Encoding'
  };
  /* Compressão só para texto; imagens já vêm comprimidas. */
  const codificacao = item.comprimivel ? codificacaoAceita(req) : null;
  let corpo = item.buf;
  if (codificacao === 'br') {
    if (!item.br) item.br = comprimirBuffer(item.buf, 'br');
    corpo = item.br;
    headers['Content-Encoding'] = 'br';
  } else if (codificacao === 'gzip') {
    if (!item.gzip) item.gzip = comprimirBuffer(item.buf, 'gzip');
    corpo = item.gzip;
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = corpo.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : corpo);
}

function _etagConfere(cabecalho, etag) {
  const alvo = String(etag).replace(/^W\//, '');
  return String(cabecalho).split(',').some(function (parte) {
    const p = parte.trim();
    return p === '*' || p.replace(/^W\//, '') === alvo;
  });
}

/* ---------------- boot: primeira visita sem tela de "inicializando" ----------------

   A Hostinger encerra o processo Node depois de ~1 minuto sem requisições;
   o próximo acesso paga o boot (normalmente < 2 s). Em vez de devolver um
   texto "inicializando... recarregue", seguramos a própria requisição e
   respondemos assim que `__CC_BOOT_READY` fica verdadeiro. Se o boot passar
   de CC_BOOT_HOLD_MS, devolvemos uma página leve que se recarrega sozinha
   quando /health informar ready:true (o visitante nunca precisa clicar em
   recarregar). */

const BOOT_HOLD_MS = _envInt('CC_BOOT_HOLD_MS', 8000, 0, 25000);
const _bootEspera = new Set();

const _BOOT_SCRIPT =
  "var t=false;function p(){if(t)return;fetch('/health?boot=1',{cache:'no-store'})" +
  ".then(function(r){return r.json()})" +
  ".then(function(j){if(j&&j.ready){t=true;location.reload();return}setTimeout(p,400)})" +
  ".catch(function(){setTimeout(p,800)})}p();";
const _BOOT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; " +
  "script-src 'sha256-" + crypto.createHash('sha256').update(_BOOT_SCRIPT).digest('base64') + "'; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function paginaEsperaBoot() {
  return '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex"><title>Corte Comigo</title>' +
    '<noscript><meta http-equiv="refresh" content="2"></noscript>' +
    '<style>html,body{height:100%;margin:0}body{display:flex;align-items:center;' +
    'justify-content:center;background:#14161B;color:#F2EEE4;font-family:system-ui,' +
    '-apple-system,"Segoe UI",sans-serif}.cx{text-align:center;padding:24px}' +
    '.brand{font-size:30px;font-weight:700;letter-spacing:-.02em}' +
    '.brand span{color:#DCA94E}.sub{margin-top:10px;font-size:14px;color:#C1BAA7}' +
    '.bar{width:170px;height:3px;margin:22px auto 0;border-radius:2px;background:#2A2F3A;overflow:hidden}' +
    '.bar i{display:block;width:40%;height:100%;background:#DCA94E;border-radius:2px;' +
    'animation:c 1.1s ease-in-out infinite}@keyframes c{0%{transform:translateX(-110%)}' +
    '100%{transform:translateX(320%)}}</style></head><body><main class="cx">' +
    '<div class="brand">Corte<span>Comigo</span></div>' +
    '<div class="sub">Abrindo automaticamente…</div>' +
    '<div class="bar"><i></i></div></main><script>' + _BOOT_SCRIPT + '</script></body></html>';
}

function responderErroBoot(res) {
  res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end('Corte Comigo — erro de inicialização:\n\n' +
    String(global.__CC_BOOT_ERROR) + '\n\nDetalhes em boot-error.log na raiz do app.');
}

/* Resposta quando o boot passou do tempo de espera (ou em pedidos que não
   são navegação): navegação HTML recebe a página que recarrega sozinha;
   API recebe JSON 503; assets recebem 503 curto. */
function servirEsperaBoot(req, res, pathname) {
  if (global.__CC_BOOT_READY) return processarRequisicao(req, res);
  if (global.__CC_BOOT_ERROR) return responderErroBoot(res);
  if (req.method === 'GET' && pathname === '/health') {
    return json(res, 503, { ok: false, ready: false }, { 'Retry-After': '1' });
  }
  if (req.method === 'GET' && pathname === '/api/versao') {
    return json(res, 200, VERSAO_BUILD, { 'Cache-Control': 'no-store' });
  }
  const aceitaHtml = String((req.headers && req.headers.accept) || '').indexOf('text/html') >= 0;
  const navegacao = req.method === 'GET' && aceitaHtml &&
    (pathname === '/' || pathname === '/index.html' || pathname.endsWith('.html') || !path.extname(pathname));
  if (navegacao) {
    const html = paginaEsperaBoot();
    res.writeHead(503, headersPadrao({
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(html),
      'Cache-Control': 'no-store',
      'Retry-After': '2',
      'Content-Security-Policy': _BOOT_CSP
    }));
    return res.end(html);
  }
  if (pathname.indexOf('/api/') === 0) {
    return json(res, 503, { ok: false, error: 'Servidor iniciando. Tente novamente em instantes.' },
      { 'Retry-After': '1' });
  }
  res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '1' });
  return res.end(req.method === 'HEAD' ? undefined : 'Iniciando...');
}

function aguardarBoot(req, res, pathname) {
  if (global.__CC_BOOT_ERROR) return responderErroBoot(res);
  if (global.__CC_BOOT_READY) return processarRequisicao(req, res);
  if (BOOT_HOLD_MS <= 0 || _bootEspera.size >= 1000) return servirEsperaBoot(req, res, pathname);
  const item = { req: req, res: res, timer: null, encerrado: false };
  item.liberar = function () {
    if (item.encerrado) return;
    item.encerrado = true;
    clearTimeout(item.timer);
    _bootEspera.delete(item);
    if (res.writableEnded || res.destroyed) return;
    if (global.__CC_BOOT_ERROR) return responderErroBoot(res);
    if (!global.__CC_BOOT_READY) return servirEsperaBoot(req, res, pathname);
    try { processarRequisicao(req, res); }
    catch (e) {
      console.error('[boot][espera]', e && (e.stack || e));
      try {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Erro interno');
      } catch (e2) { /* conexão já fechada */ }
    }
  };
  res.once('close', function () {
    if (item.encerrado || res.writableEnded) return;
    item.encerrado = true;
    clearTimeout(item.timer);
    _bootEspera.delete(item);
  });
  item.timer = setTimeout(function () {
    if (item.encerrado) return;
    item.encerrado = true;
    _bootEspera.delete(item);
    if (res.writableEnded || res.destroyed) return;
    try { servirEsperaBoot(req, res, pathname); }
    catch (e) {
      console.error('[boot][espera]', e && (e.stack || e));
      try { if (!res.writableEnded) { res.writeHead(503, { 'Cache-Control': 'no-store' }); res.end(); } } catch (e2) {}
    }
  }, BOOT_HOLD_MS);
  if (item.timer.unref) item.timer.unref();
  _bootEspera.add(item);
}

function liberarEsperaBoot() {
  if (!_bootEspera.size) return;
  const lista = Array.from(_bootEspera);
  for (const item of lista) {
    try { item.liberar(); }
    catch (e) { console.error('[boot][espera]', e && (e.stack || e)); }
  }
}

function marcarBootErro(mensagem) {
  global.__CC_BOOT_ERROR = mensagem;
  liberarEsperaBoot();
}

/* ---------------- servidor ---------------- */

function _pathnameDe(req) {
  const bruto = req.url || '/';
  if (bruto.charCodeAt(0) !== 47) {
    try { return new URL(bruto, 'http://localhost').pathname; } catch (e) { return '/'; }
  }
  const q = bruto.indexOf('?');
  let p = q >= 0 ? bruto.slice(0, q) : bruto;
  const h = p.indexOf('#');
  if (h >= 0) p = p.slice(0, h);
  return p || '/';
}

function processarRequisicao(req, res) {
  const pathname = _pathnameDe(req);
  if (_metrics && !res.__ccMetricas) {
    res.__ccMetricas = true;
    res.on('finish', _aoFinalizarRequisicao);
  }

  /* Durante o boot o servidor JÁ escuta (Hostinger exige listen() rápido).
     /health e /api/versao respondem na hora (monitoramento/deploy); as
     demais requisições aguardam o boot terminar em vez de mostrar um aviso.
     Se o boot falhou, responde com o MOTIVO no corpo (a app fica viva só
     para diagnóstico; em produção ela nunca serve a aplicação nesse estado). */
  if (!global.__CC_BOOT_READY) {
    if (req.method === 'GET' && pathname === '/health') {
      return json(res, 503, { ok: false, ready: false },
        { 'Retry-After': global.__CC_BOOT_ERROR ? '2' : '1' });
    }
    if (req.method === 'GET' && pathname === '/api/versao') {
      return json(res, 200, VERSAO_BUILD, { 'Cache-Control': 'no-store' });
    }
    if (global.__CC_BOOT_ERROR) return responderErroBoot(res);
    return aguardarBoot(req, res, pathname);
  }

  if (req.method === 'GET' && pathname === '/health') {
    return void (async () => {
      let ok = false;
      try {
        const { knex } = require('./backend/pool');
        const r = await knex.raw('SELECT 1 AS ok');
        ok = !!(r && r.rows && r.rows[0] && r.rows[0].ok === 1);
      } catch (e) { ok = false; }
      /* resposta mínima — sem versão/stack/nome de servidor.
         Inclui estado do sync e métricas de processo (sem dados sensíveis). */
      const corpo = { ok, ready: true };
      /* [SEGURANÇA] /health é público: expõe apenas o estado, nunca as
         mensagens cruas de erro do Postgres/Supabase (nomes de tabela,
         host, detalhes de conexão etc.). */
      try {
        if (global.DB && typeof global.DB.statusSync === 'function') {
          const st = global.DB.statusSync() || {};
          corpo.sync = {
            emAndamento: !!st.emAndamento,
            filaPendente: !!st.filaPendente,
            pendentes: Number(st.pendentes) || 0,
            colecoesComErro: (Array.isArray(st.colecoesComErro) ? st.colecoesComErro : []).map(function (c) {
              if (typeof c === 'string') return { colecao: c };
              return { colecao: c && c.colecao, tentativas: c && c.tentativas };
            }),
            colecoesSujas: Array.isArray(st.colecoesSujas) ? st.colecoesSujas : [],
            ultimoErroEm: st.ultimoErroEm
              ? { colecao: st.ultimoErroEm.colecao, em: st.ultimoErroEm.em, tentativas: st.ultimoErroEm.tentativas }
              : null,
            ultimoOkEm: st.ultimoOkEm || null,
            passadas: Number(st.passadas) || 0,
            processadas: Number(st.processadas) || 0,
            chunk: st.chunk
          };
        }
      } catch (e) { /* opcional */ }
      try {
        if (global.DB && typeof global.DB.statusConfig === 'function') {
          const cf = global.DB.statusConfig() || {};
          corpo.config = {
            emAndamento: !!cf.emAndamento,
            ultimaEm: cf.ultimaEm || null,
            ultimaOkEm: cf.ultimaOkEm || null,
            ultimoErroEm: cf.ultimoErroEm || null,
            ultimoErro: cf.ultimoErro ? true : null,
            alteracoes: Number(cf.alteracoes) || 0,
            pulou: Number(cf.pulou) || 0
          };
        }
      } catch (e) { /* opcional */ }
      try {
        const m = _metrics ? _metrics.snapshot() : null;
        if (m) {
          corpo.uptimeS = m.uptimeS;
          corpo.rssMB = m.rssMB;
          corpo.eventLoopLag = m.eventLoopLag;
          corpo.requisicoes = m.requisicoes;
          corpo.erros5xx = m.erros5xx;
        }
      } catch (e) { /* opcional */ }
      if (corpo.sync && corpo.sync.ultimoErroEm) corpo.ok = ok;
      json(res, ok ? 200 : 503, corpo);
    })();
  }
  /* Identifica qual build esta no ar — a tela de login mostra isso para
     confirmar, em 1 segundo, se o redeploy realmente subiu o código novo.
     Ordem: VERSAO_BUILD (hosting nem sempre publica o .git) -> .git/HEAD
     -> data do deploy (mtime de server.js). */
  if (req.method === 'GET' && pathname === '/api/versao') {
    return json(res, 200, VERSAO_BUILD, { 'Cache-Control': 'no-store' });
  }

  /* magic-link */
  if (req.method === 'GET' && pathname === '/magic-link') {
    let urlMagic;
    try { urlMagic = new URL(req.url, 'http://localhost'); } catch (e) { urlMagic = null; }
    const tk = urlMagic ? urlMagic.searchParams.get('token') : null;
    if (!tk) { res.writeHead(400, headersPadrao({ 'Content-Type': 'text/plain; charset=utf-8' })); return res.end('Token ausente.'); }
    const html = '<!DOCTYPE html>\n<html lang="pt-BR">\n<head><meta charset="UTF-8"><meta http-equiv="refresh" content="0;url=../admin/">\n<title>Entrando...</title></head>\n<body><p>Entrando no Corte Comigo...</p><script src="../shared/js/magic-link.js"></script></body></html>';
    res.writeHead(200, headersPadrao({ 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html), 'Cache-Control': 'no-store' }));
    return res.end(html);
  }
  /* super-admin routes */
  if (pathname.indexOf('/api/super-admin/') === 0) {
    return void handleSuperAdmin(req, res, pathname, new URL(req.url, 'http://localhost'));
  }
  if (req.method === 'POST' && pathname === '/api/referral/track') {
    return void handleReferralTrack(req, res);
  }
  if (req.method === 'POST' && pathname === '/api/rpc') return handleRpc(req, res);
  if (req.method === 'GET' && pathname.indexOf('/api/public/') === 0) {
    return handlePublicGet(req, res, pathname, new URL(req.url, 'http://localhost'));
  }
  if (req.method === 'POST' && pathname === '/webhooks/mercadopago') {
    return handleWebhookMercadoPago(req, res, new URL(req.url, 'http://localhost'));
  }
  if (req.method === 'GET' || req.method === 'HEAD') return servirEstatico(req, res, pathname);
  res.writeHead(405);
  res.end('Método não permitido');
}

const server = http.createServer(function (req, res) {
  aplicarHeadersPadrao(res);
  processarRequisicao(req, res);
});

/* Endurecimento do servidor HTTP (uso profissional):
   - keepAliveTimeout > headersTimeout evita 502 intermitente atrás de proxy;
   - requestTimeout limita requisição lenta/emperrada;
   - maxConnections limita abuso de conexões abertas. */
server.keepAliveTimeout = Number(process.env.HTTP_KEEPALIVE_MS || 65000);
server.headersTimeout = Number(process.env.HTTP_HEADERS_TIMEOUT_MS || 66000);
server.requestTimeout = Number(process.env.HTTP_REQUEST_TIMEOUT_MS || 30000);
server.maxHeadersCount = 100;
server.maxConnections = Number(process.env.HTTP_MAX_CONNECTIONS || 1024);

/* Shutdown gracioso: em SIGTERM/SIGINT (deploy, restart, Hostinger dormindo)
   para de aceitar conexões, drena os jobs e faz DB.flush() para não perder
   nenhuma alteração que ainda estava só na memória. */
let _encerrando = false;
async function encerrarServidor(sinal) {
  if (_encerrando) return;
  _encerrando = true;
  console.log('[shutdown] recebido ' + sinal + ' — drenando...');
  try { pararJobs(); } catch (e) { /* opcional */ }
  try { server.close(); } catch (e) { /* opcional */ }
  try {
    if (global.DB && typeof global.DB.flush === 'function') {
      const r = await global.DB.flush({ timeoutMs: 15000 });
      if (r && r.ok === false) console.error('[shutdown] flush incompleto:', JSON.stringify((r && r.erros) || []));
    }
  } catch (e) { console.error('[shutdown] flush falhou:', (e && e.message) || e); }
  process.exit(0);
}
process.on('SIGTERM', () => { encerrarServidor('SIGTERM'); });
process.on('SIGINT', () => { encerrarServidor('SIGINT'); });

/* Inicializa a persistência (PostgreSQL) antes de atender requisições */
const boot = require('./backend/boot');

/* Se o PostgreSQL local (portátil em .pg/) não estiver na porta 5432,
   inicia-o automaticamente — assim `npm run dev` funciona sem setup. */
const net = require('net');
const child_process = require('child_process');

function portaAberta(porta, ms) {
  return new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port: porta });
    s.setTimeout(ms || 1200);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => { s.destroy(); resolve(false); });
    s.once('timeout', () => { s.destroy(); resolve(false); });
  });
}

function iniciarPostgresLocal() {
  const pgCtl = path.join(__dirname, '.pg', 'pgsql', 'bin', 'pg_ctl.exe');
  const dataDir = path.join(__dirname, '.pg', 'data');
  const logFile = path.join(__dirname, '.pg', 'pg.log');
  if (!fs.existsSync(pgCtl) || !fs.existsSync(dataDir)) return Promise.resolve(false);
  console.log('  [postgres] porta 5432 fechada — iniciando banco local (.pg)...');
  return new Promise(resolve => {
    child_process.execFile(pgCtl, ['-D', dataDir, '-l', logFile, 'start'], { timeout: 30000 }, err => {
      if (err) {
        console.log('  [postgres] já estava em execução ou houve erro: ' + (err.message || err));
        return resolve(true);
      }
      resolve(true);
    });
  });
}

/* Banco é remoto (Render/Neon etc.) quando DATABASE_URL existe e aponta
   para um host diferente de localhost. Nesse caso NÃO checamos a porta
   local 5432 — a conexão é do pool e o boot decide por ela. */
function bancoRemoto() {
  const url = process.env.DATABASE_URL || '';
  if (!url) return false;
  try {
    const h = new URL(url).hostname;
    return !(h === '127.0.0.1' || h === 'localhost' || h === '::1');
  } catch (e) {
    return false;
  }
}

/* Agendador sequencial: o próximo ciclo só é marcado DEPOIS que o anterior
   termina (nunca sobrepõe execuções) e para junto no shutdown. Antes era
   setInterval: um ciclo lento empilhava execuções concorrentes e segurava
   o event loop. */
const _jobs = [];
function agendarJob(nome, fn, intervaloMs) {
  let timer = null;
  let parado = false;
  async function ciclo() {
    if (parado) return;
    try { await fn(); } catch (e) { console.error('[' + nome + '][job]', e && (e.stack || e)); }
    if (!parado) timer = setTimeout(ciclo, intervaloMs);
    if (timer.unref) timer.unref();
  }
  timer = setTimeout(ciclo, 0);
  if (timer.unref) timer.unref();
  _jobs.push({ nome, parar: () => { parado = true; if (timer) clearTimeout(timer); } });
}
function pararJobs() {
  for (const j of _jobs) { try { j.parar(); } catch (e) { /* opcional */ } }
}

/* Auto-ping para manter o processo acordado na Hostinger. A plataforma
   encerra o app após ~1 min sem requisições; o cron externo (GitHub Actions)
   é irregular, então o próprio app chama /health no domínio público a cada
   CC_KEEPALIVE_MS (padrão 15000 ms; 0 desliga). Só roda com banco remoto
   (produção) para nunca acordar o site a partir do ambiente local. Se o
   ping falhar, é silencioso: a retenção de requisição no boot + página de
   espera automática continuam cobrindo qualquer cold start. */
function iniciarKeepAliveProprio() {
  if (!bancoRemoto()) return;
  const msEnv = Number(process.env.CC_KEEPALIVE_MS);
  const intervalo = Number.isFinite(msEnv) && msEnv >= 0 ? msEnv : 15000;
  if (intervalo <= 0) return;
  let base = String(process.env.CC_KEEPALIVE_URL || '').trim();
  if (!base) {
    const appUrl = String(process.env.APP_URL || '').trim();
    if (/^https?:\/\//i.test(appUrl)) {
      try {
        const h = new URL(appUrl).hostname;
        if (!(h === '127.0.0.1' || h === 'localhost' || h === '::1')) base = appUrl;
      } catch (e) { /* APP_URL inválida */ }
    }
  }
  if (!base) base = 'https://www.cortecomigo.shop';
  let url;
  try { url = new URL('/health?keepalive=1&self=1', base); } catch (e) { return; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  const mod = url.protocol === 'http:' ? require('http') : require('https');
  console.log('[keepalive] auto-ping a cada ' + intervalo + 'ms em ' + url.origin + '/health');
  agendarJob('keepalive', function () {
    return new Promise(function (resolve) {
      let fim = false;
      function terminar() { if (fim) return; fim = true; resolve(); }
      try {
        const req = mod.get(url, {
          headers: { 'User-Agent': 'CorteComigo-SelfKeepalive/1', 'Accept': 'application/json' }
        }, function (resp) {
          resp.resume();
          resp.on('end', terminar);
          resp.on('error', terminar);
        });
        req.setTimeout(10000, function () { try { req.destroy(); } catch (e) {} terminar(); });
        req.on('error', terminar);
      } catch (e) { terminar(); }
    });
  }, Math.max(5000, intervalo));
}

(async function iniciar() {
  /* LISTEN IMEDIATO: a Hostinger mata o processo se listen() não vier em
     ~3 segundos. O boot (migrações + carga do banco) demora mais que isso,
     então escutamos já; até `__CC_BOOT_READY=true` as requisições ficam
     retidas por alguns instantes (aguardarBoot) e são respondidas assim que
     o app fica pronto, sem tela de "inicializando". */
  server.listen(PORTA, () => {
    console.log('  [boot] servidor escutando na porta ' + PORTA + ' (aguardando boot...)');
  });

  if (!bancoRemoto()) {
    let bancoOk = await portaAberta(5432);
    /* Só auto-inicia o PostgreSQL portátil (.pg/) quando ele EXISTE no
       diretório — ou seja, ambiente local de desenvolvimento. Em servidor
       (ex.: Hostinger) ".pg" não existe: nenhum PG local deve ser tentado,
       o banco obrigatoriamente vem de DATABASE_URL. */
    const temPgPortatil = fs.existsSync(path.join(__dirname, '.pg', 'pgsql', 'bin', 'pg_ctl.exe'));
    if (!bancoOk && temPgPortatil) {
      await iniciarPostgresLocal();
      for (let i = 0; i < 24 && !bancoOk; i++) {
        await new Promise(r => setTimeout(r, 500));
        bancoOk = await portaAberta(5432);
      }
    }
    if (!bancoOk) {
      const urlInfo = process.env.DATABASE_URL
        ? 'DATABASE_URL está definida mas o host "' + (function () { try { return String(new URL(process.env.DATABASE_URL).host); } catch (e) { return '<URL inválida>'; } })() + '" não respondeu na porta 5432.'
        : 'DATABASE_URL NÃO está definida no servidor.';
      console.error('[boot] PostgreSQL inacessível. ' + urlInfo);
      console.error('[boot] No servidor, configure DATABASE_URL apontando para um PostgreSQL acessível (ex.: servidor do próprio plano, Supabase ou Neon).');
      escreverBootErro('PostgreSQL inacessível no servidor.', urlInfo);
      marcarBootErro('PostgreSQL inacessível. ' + urlInfo);
      return; /* mantém o processo vivo só para devolver o erro via HTTP */
    }
  }

  /* Auto-migração: aplica migrações pendentes ANTES de carregar o schema.
     Só roda quando MIGRATION_DATABASE_URL está configurada (role privilegiada,
     necessária para criar tipos/roles/RLS); desligue com AUTO_MIGRATE=0.
     Sem isso, tabelas novas (ex.: reports) faltam e o boot morre em
     "relation ... does not exist". Mantém o deploy em dia sem passo manual. */
  if (process.env.MIGRATION_DATABASE_URL && process.env.AUTO_MIGRATE !== '0') {
    /* Guard: o deploy é remoto mas MIGRATION_DATABASE_URL aponta para o host
       local (127.0.0.1/localhost) — erro clássico de copiar o .env.example.
       Em vez de um ECONNREFUSED sem contexto, orientamos sobre como corrigir. */
    if (bancoRemoto()) {
      let migHost = null;
      try { migHost = new URL(process.env.MIGRATION_DATABASE_URL).hostname; } catch (e) { /* não é uma URL */ }
      if (migHost === '127.0.0.1' || migHost === 'localhost' || migHost === '::1') {
        console.error('[migrate] MIGRATION_DATABASE_URL aponta para "' + migHost +
          ':5432", mas o banco do app é remoto (Render/Neon).');
        console.error('[migrate] Configure MIGRATION_DATABASE_URL com a "Internal Database URL" do Postgres');
        console.error('[migrate] no painel do Render (mesmo host e usuário dono do DATABASE_URL de produção).');
        escreverBootErro('MIGRATION_DATABASE_URL aponta para localhost mas o banco do app é remoto.',
          'Use a URL do PostgreSQL remoto (mesmo host do DATABASE_URL) na MIGRATION_DATABASE_URL.');
        process.exit(1);
      }
    }
    try {
      const knexFactory = require('knex');
      const cfg = require('./knexfile').production;
      const dbMig = knexFactory({
        client: cfg.client,
        connection: cfg.connection,
        migrations: cfg.migrations,
        pool: { min: 0, max: 1 }
      });
      const res = await dbMig.migrate.latest();
      const lote = Array.isArray(res) ? res[0] : res;
      const aplicadas = Array.isArray(res) && Array.isArray(res[1]) ? res[1] : [];
      console.log('[migrate] schema OK (lote ' + lote +
        (aplicadas.length ? ', ' + aplicadas.length + ' migração(ões) aplicada(s)' : ', nada pendente') + ').');
      await dbMig.destroy();
    } catch (e) {
      console.error('[migrate] falha ao aplicar migrações:', (e && (e.message || e)) || e);
      escreverBootErro('Falha ao aplicar as migrações no PostgreSQL:',
        (e && e.stack) || (e && (e.message || e)) || e);
      marcarBootErro('Falha ao aplicar as migrações: ' + ((e && (e.message || e)) || e));
      return;
    }
  }

  try {
    await comTimeout(boot.init(), 240000,
      '[boot] boot.init excedeu 240s (conexao com o banco travou?)');
  } catch (e) {
    console.error('[boot] Falha ao carregar o banco de dados:', e);
    escreverBootErro('Falha ao carregar o banco de dados (boot.init):', (e && e.stack) || (e && (e.message || e)) || e);
    marcarBootErro('Falha ao carregar o banco de dados: ' + ((e && ((e.message || e))) || e));
    return;
  }

  /* A partir daqui a aplicação JÁ responde — jobs e bot rodam em
     paralelo e NUNCA podem segurar o boot. (Antes, Bot.start() vinha
     antes do flag; se ele travasse, ficava "inicializando..." para sempre.) */
  global.__CC_BOOT_READY = true;
  liberarEsperaBoot();
  try { fs.writeFileSync(path.join(__dirname, 'boot-error.log'), ''); } catch (e) { /* opcional */ }
  iniciarKeepAliveProprio();

  /* Vigia: se algo segurar o boot, registra para diagnóstico em boot-error.log */
  setInterval(() => {
    if (global.__CC_BOOT_READY || global.__CC_BOOT_ERROR) return;
    try { fs.appendFileSync(path.join(__dirname, 'boot-error.log'),
      '[' + new Date().toISOString() + '] boot ainda nao pronto...\n', 'utf8'); } catch (e) { /* opcional */ }
  }, 30000);

  /* Job diário dos relatórios: padrão de TODOS os planos pagos.
     Ao virar o dia (00:00) grava o snapshot de faturamento por loja;
     no boot de um dia novo também cobre o dia anterior (catch-up).
     Roda a cada 10 min (não a cada 60s) — o cálculo já é O(agendamentos)
     em passada única; frequência maior não muda o dado, só o snapshot
     do dia corrente, e sobrecarrega o event loop à toa. */
  {
    async function garantirRelatoriosDiarios() {
      try {
        const hoje = global.DB.hojeISO();
        const internos = global.__CC_INTERNAL || {};
        if (typeof internos.gerarDiariosParaData === 'function') {
          internos.gerarDiariosParaData(hoje);
          console.log('[relatorios] snapshot diário atualizado (' + hoje + ')');
        }
      } catch (e) {
        console.error('[relatorios][job]', e);
      }
    }
    agendarJob('relatorios', garantirRelatoriosDiarios, 10 * 60 * 1000);
  }

  /* Recarga automática das tabelas de configuração direto do PostgreSQL:
     alterações feitas no banco (hPanel/SQL) em plans, platform_settings e
     free_access/discount_percent de users passam a valer sem reiniciar.
     Intervalo por CC_CONFIG_RELOAD_MS (padrão 20000 ms; 0 desliga). */
  {
    const _msEnv = Number(process.env.CC_CONFIG_RELOAD_MS);
    const intervaloMs = Number.isFinite(_msEnv) && _msEnv >= 0 ? _msEnv : 20 * 1000;
    if (intervaloMs > 0 && global.DB && typeof global.DB.recarregarConfig === 'function') {
      async function recarregarConfigBanco() {
        const r = await global.DB.recarregarConfig();
        if (r && r.ok && r.alteracoes > 0) {
          console.log('[config] recarga do banco aplicou ' + r.alteracoes + ' alteração(ões)');
        } else if (r && !r.ok) {
          console.error('[config][job] ' + (r.erro || 'falha na recarga'));
        }
      }
      agendarJob('config-reload', recarregarConfigBanco, intervaloMs);
    }
  }

  /* Job de lembretes por e-mail (Gmail): envia 1 dia antes e no dia do
     agendamento. As marcas persistidas (lembrete_email_em /
     lembrete_dia_email_em) evitam reenvio; roda no boot e a cada 30
     minutos, sem depender de o dono abrir o painel. */
  {
    async function enviarLembretesAmanha() {
      try {
        const internos = global.__CC_INTERNAL || {};
        if (typeof internos.gerarLembretesAmanha === 'function') {
          const r = internos.gerarLembretesAmanha();
          if (r && r.enviados) console.log('[lembretes] e-mails de lembrete enviados: ' + r.enviados);
        }
      } catch (e) {
        console.error('[lembretes][job]', e);
      }
    }
    agendarJob('lembretes', enviarLembretesAmanha, 30 * 60 * 1000);
  }

  /* Job de assinatura: ao terminar os 10 dias grátis de uma loja, marca a
     assinatura como expirada e avisa o dono para escolher o plano que deseja
     renovar (a cobrança é gerada quando ele escolhe). Roda no boot e a cada
     30 minutos. */
  {
    async function vencerTrialsExpirados() {
      try {
        const internos = global.__CC_INTERNAL || {};
        if (typeof internos.vencerTrialsExpirados === 'function') {
          const r = await internos.vencerTrialsExpirados();
          if (r && r.vencidos) console.log('[assinatura] trials vencidos processados: ' + r.vencidos);
        }
      } catch (e) {
        console.error('[assinatura][job]', e);
      }
    }
    agendarJob('trials', vencerTrialsExpirados, 30 * 60 * 1000);
  }

  /* Job de indicações: um pagamento real só vira assinante qualificado e
     gera comissão depois do prazo de reembolso do site (7 dias, CDC art.
     49). Roda no boot e a cada 30 minutos; a tela de resultados também
     materializa sob demanda. Idempotente por pagamento. */
  {
    async function amadurecerIndicacoes() {
      try {
        const internos = global.__CC_INTERNAL || {};
        if (typeof internos.madurarComissoesIndicacao === 'function') {
          const r = internos.madurarComissoesIndicacao();
          if (r && r.criadas) console.log('[indicacoes] comissões liberadas após carência: ' + r.criadas);
        }
      } catch (e) {
        console.error('[indicacoes][job]', e);
      }
    }
    agendarJob('indicacoes', amadurecerIndicacoes, 30 * 60 * 1000);
  }

  try {
    const ew = require('./backend/workers/emailWorker');
    if (typeof ew.iniciarEmailWorker === 'function') ew.iniciarEmailWorker();
  } catch (e) { console.error('[boot][emailWorker]', (e && e.message) || e); }

  try { Promise.resolve(Bot.start()).catch(e => console.error('[boot][bot]', (e && (e.message || e)) || e)); }
  catch (e) { console.error('[boot][bot]', (e && (e.message || e)) || e); }
  console.log('');
  console.log('  Corte Comigo rodando:');
  console.log('  Catálogo público : http://localhost:' + PORTA + '/public/catalogo.html');
  console.log('  Painel admin     : http://localhost:' + PORTA + '/admin/login.html');
  console.log('  Banco de dados   : PostgreSQL (cortecerto)');
  console.log('  Códigos de acesso são enviados por e-mail (Gmail), com código demo no terminal e na tela de login.');
  if (process.env.GMAIL_USER && process.env.GMAIL_PASS) {
    // [SEGURANÇA] Mascarar e-mail no log de boot
    console.log('  E-mail (código)  : Gmail real (' + mascararEmail(process.env.GMAIL_USER) + ')');
  } else {
    console.log('  E-mail (código)  : MODO DEMO — configure GMAIL_USER/GMAIL_PASS no painel do Render para o código chegar no e-mail.');
  }
  console.log(process.env.MERCADOPAGO_ACCESS_TOKEN
    ? '  Pagamentos PIX   : Mercado Pago (' +
      (/^TEST-/.test(process.env.MERCADOPAGO_ACCESS_TOKEN) ? 'sandbox/teste' : 'chave configurada') + ')'
    : '  Pagamentos PIX   : MODO SIMULADO — configure MERCADOPAGO_ACCESS_TOKEN no .env');
  if (process.env.GEMINI_API_KEY) {
    console.log('  Atendente bot    : IA Gemini ativa (' + (process.env.GEMINI_MODEL || 'gemini-2.0-flash') + ')');
  } else {
    console.log('  Atendente bot    : classificação por palavras-chave — coloque GEMINI_API_KEY no .env para usar a IA Gemini');
  }
  console.log('');
})();
