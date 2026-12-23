# Contrato Redis — Corte Comigo

Este documento congela a interface dos módulos Redis (sprint `redis-core`).
Valido a partir da assinatura abaixo; alterações exigem sync do time (A, B, C).

## Módulos e assinaturas

### backend/redis.js
- `getRedis()` → cliente ioredis | `null`
  - Retorna `null` quando `REDIS_ENABLED=0` ou conexão falha.
  - Nunca lança exceção.
- `isRedisReady()` → boolean

### backend/cache.js
- `cacheGet(key)` → valor | `null` (JSON.parse com try/catch; erro → `null`)
- `cacheSet(key, valor, ttlSegundos)` → boolean
- `cacheDel(key)` → boolean
- `cacheWrap(key, ttl, loaderFn)` → valor (single-flight via Map de promessas)

### backend/ratelimit.js
- `rateLimit({ chave, max, janelaSegundos })` → `{ permitido, restante, resetEmMs }`
  - Script Lua atômico quando Redis disponível.
  - Fallback em memória quando Redis off/erro.

### backend/queue.js
- `getQueue(nome)` → fila BullMQ | `null`
- `enqueue(nome, dados, opcoes)` → boolean
  - `opcoes.jobId` determinístico → idempotência (mesmo `jobId` = 1 processamento)

## Regras globais

1. **Nunca lança erro.** Redis fora / erro de conexão → fallback em memória, app segue.
2. **Prefixo de cache:** `cc:v1:`.
3. **Único cliente ioredis** (unificado entre `backend/redis.js`, `backend/queue.js` e BullMQ).
4. **Nunca commitar `.env` real.** Segredos (`REDIS_URL`) ficam fora do git.
5. `REDIS_ENABLED=0` → app sobe sem Redis (modo degrade).
6. Webhook com mesmo `jobId` não processa 2× (idempotência).

## Prova de aceite (D1)
`node -e "require('./backend/redis');require('./backend/cache');require('./backend/ratelimit');require('./backend/queue');console.log('ok')"` → `ok`
