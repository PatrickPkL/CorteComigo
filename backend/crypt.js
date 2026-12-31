'use strict';
/* ============================================================
   Corte Comigo - crypt.js
   Criptografia em repouso de dados sensiveis (phone/email).

   v2 (atual): AES-256-GCM com chave derivada por scrypt
   (N=16384, r=8, p=1, salt de dominio) a partir de DB_ENCRYPT_KEY e
   AAD de dominio. Formato:
       enc:v2:<iv_hex>:<tag_hex>:<ciphertext_hex>

   v1 (legado, somente leitura): AES-256-GCM com chave = SHA-256(key).
   Mantido para descriptografar registros antigos; ao serem regravados
   pelo sync eles sao promovidos automaticamente para v2 (migracao
   preguicosa, sem script de banco):
       enc:v1:<iv_hex>:<tag_hex>:<ciphertext_hex>

   Tambem expoe hash SHA-256 (hex) dos valores para unicidade e
   busca sem quebrar a criptografia (colunas *_hash).
   ============================================================ */

const crypto = require('crypto');

/* ============================================================
   Fail-closed: sem DB_ENCRYPT_KEY este modulo NUNCA grava/retorna
   dados em texto puro por descuido. Lanca erro (que o RPC converte
   em 500) exigindo que o operador configure a chave ou assuma
   explicitamente o modo inseguro (CC_CRYPT_INSECURE_PLAINTEXT=1),
   destinado apenas a demos/locais sem dados reais.
   ============================================================ */

const _ENCRYPT_KEY = process.env.DB_ENCRYPT_KEY || '';
const _ALLOW_PLAINTEXT = String(process.env.CC_CRYPT_INSECURE_PLAINTEXT || '').trim() === '1';

const _KDF_SALT = Buffer.from('cortecomigo:db-encrypt:v2:salt', 'utf8');
const _KDF_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const _AAD_V2 = Buffer.from('cortecomigo:db-encrypt:v2', 'utf8');
let _chaveV2 = null;

function _semChave() {
  if (_ENCRYPT_KEY) return false;
  if (_ALLOW_PLAINTEXT) return false; // opt-in explicito e inseguro (demo)
  throw new Error(
    'CRYPTO-FAIL-CLOSED: DB_ENCRYPT_KEY nao configurado - criptografia em ' +
    'repouso desativada. Defina DB_ENCRYPT_KEY ou assuma explicitamente o ' +
    'modo inseguro com CC_CRYPT_INSECURE_PLAINTEXT=1 (apenas demo).'
  );
}

/* v1 (legado): chave unica derivada por SHA-256. Mantida so para leitura. */
function _deriveKeyV1() {
  return _ENCRYPT_KEY ? crypto.createHash('sha256').update(_ENCRYPT_KEY).digest() : null;
}

/* v2: derivacao lenta (scrypt) com salt de dominio, cacheada no processo. */
function _deriveKeyV2() {
  if (_chaveV2) return _chaveV2;
  if (!_ENCRYPT_KEY) return null;
  _chaveV2 = crypto.scryptSync(String(_ENCRYPT_KEY), _KDF_SALT, 32, _KDF_PARAMS);
  return _chaveV2;
}

function criptografar(texto) {
  if (texto === null || texto === undefined || texto === '') return texto == null ? null : String(texto);
  const key = _deriveKeyV2();
  if (!key) {
    if (!_ALLOW_PLAINTEXT) _semChave(); // sempre lanca se a flag nao foi assumida
    return String(texto); // opt-in explicito e inseguro (demo)
  }
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(_AAD_V2);
    const encrypted = Buffer.concat([cipher.update(String(texto), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return 'enc:v2:' + iv.toString('hex') + ':' + tag.toString('hex') + ':' + encrypted.toString('hex');
  } catch (e) {
    throw new Error('CRYPTO-FAIL-CLOSED: falha ao criptografar dado sensivel (' + (e && e.message || 'erro') + ').');
  }
}

function _descriptografarV1(parts) {
  const key = _deriveKeyV1();
  if (!key) {
    if (!_ALLOW_PLAINTEXT) _semChave();
    return null;
  }
  const iv = Buffer.from(parts[2], 'hex');
  const tag = Buffer.from(parts[3], 'hex');
  const encrypted = Buffer.from(parts[4], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return decipher.update(encrypted) + decipher.final('utf8');
}

function _descriptografarV2(parts) {
  const key = _deriveKeyV2();
  if (!key) {
    if (!_ALLOW_PLAINTEXT) _semChave();
    return null;
  }
  if (parts.length !== 5) throw new Error('formato v2 invalido');
  const iv = Buffer.from(parts[2], 'hex');
  const tag = Buffer.from(parts[3], 'hex');
  const encrypted = Buffer.from(parts[4], 'hex');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('parametros v2 invalidos');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(_AAD_V2);
  decipher.setAuthTag(tag);
  return decipher.update(encrypted) + decipher.final('utf8');
}

function descriptografar(texto) {
  if (!texto || typeof texto !== 'string') return texto;
  if (!texto.startsWith('enc:v2:') && !texto.startsWith('enc:v1:')) return texto; // ja esta em claro (legado/demo)
  const parts = texto.split(':');
  try {
    if (texto.startsWith('enc:v2:')) {
      const out = _descriptografarV2(parts);
      if (out === null) return texto; // opt-in inseguro (demo): devolve como esta
      return out;
    }
    const out = _descriptografarV1(parts);
    if (out === null) return texto; // opt-in inseguro (demo): devolve como esta
    return out;
  } catch (e) {
    throw new Error('CRYPTO-FAIL-CLOSED: falha ao descriptografar dado sensivel (' + (e && e.message || 'erro') + ').');
  }
}

function hashSHA256(valor) {
  if (valor == null) return null;
  return crypto.createHash('sha256').update(String(valor)).digest('hex');
}

/* ============================================================
   Tokens sensiveis em repouso (sessao, OTP, reset, magic link).
   Guardamos somente HMAC-SHA256 com "pepper" do servidor e escopo
   (dominio separado por tipo de token), formato h1:<hex>.
   - Pepper: CC_TOKEN_PEPPER; se ausente, derivado de DB_ENCRYPT_KEY;
     se nenhum existir, cai num rotulo fixo (compatibilidade local).
   - Registros antigos em texto puro continuam aceitos por
     tokenConfere() (migracao preguicosa: ao expirar/renovar viram h1).
   ============================================================ */
function _pepperToken() {
  const p = String(process.env.CC_TOKEN_PEPPER || process.env.DB_ENCRYPT_KEY || '').trim();
  return p ? 'cortecomigo:token-pepper:v1:' + p : 'cortecomigo:token-pepper:v1:fallback';
}

function hashToken(valor, escopo) {
  if (valor == null) return null;
  const h = crypto.createHmac('sha256', _pepperToken())
    .update(String(escopo || 'token') + ':' + String(valor))
    .digest('hex');
  return 'h1:' + h;
}

function tokenConfere(armazenado, valor, escopo) {
  if (armazenado == null || valor == null) return false;
  const a = String(armazenado);
  const v = String(valor);
  if (!a || !v) return false;
  if (a.indexOf('h1:') === 0) {
    const esperado = Buffer.from(a.slice(3), 'utf8');
    const calculado = Buffer.from(hashToken(v, escopo).slice(3), 'utf8');
    return esperado.length === calculado.length && crypto.timingSafeEqual(esperado, calculado);
  }
  /* legado em texto puro: comparacao em tempo constante */
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(v, 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/* Conveniencia para normalizar telefone antes de cifrar/buscar */
function normalizarTelefone(v) {
  return String(v || '').replace(/\D/g, '');
}

/* Encapsula um par sensivel (valor + hash) para persistencia */
function campoSensivel(valor) {
  const norm = typeof valor === 'string' && /^\d{8,}$/.test(valor.replace(/\D/g, ''))
    ? normalizarTelefone(valor)
    : String(valor == null ? '' : valor).trim();
  if (!norm) return { valor: null, hash: null };
  return { valor: criptografar(norm), hash: hashSHA256(norm.toLowerCase()) };
}

module.exports = {
  criptografar,
  descriptografar,
  hashSHA256,
  hashToken,
  tokenConfere,
  normalizarTelefone,
  campoSensivel
};
