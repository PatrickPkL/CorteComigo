# Contrato Redis — Corte Comigo (sprint v3.1)

> Congelado em 11h do sábado. Qualquer mudança de assinatura exige aviso às 3 trilhas.

## Regra de ouro: fail-open
- `REDIS_ENABLED=0` → `getRedis()` retorna `null` imediatamente; nada tenta conectar.
- Redis fora/erro/timeout → **nunca lança exceção** para o chamador.
- Cache e rate limit caem no **fallback em memória** do processo.
- `/health` **não depende** do Redis (200 se o banco estiver ok).
- BullMQ usa conexão própria (`maxRetriesPerRequest: null`); sem Redis, `getQueue()` → `null`.

## Variáveis de ambiente
| Variável | Valores | Efeito |
|---|---|---|
| `REDIS_ENABLED` | `0` / `1` | liga/desliga o Redis |
| `REDIS_URL` | `redis://...` / `rediss://...` | conexão (TLS com `rediss://`) |
| `WORKERS_ENABLED` | `0` / `1` | sobe workers BullMQ (opcional) |

## `backend/redis.js`
| Export | Retorno |
|---|---|
| `getRedis()` | cliente ioredis ou `null` |
| `isRedisReady()` | `boolean` |
| `getBullConnection()` | conexão BullMQ ou `null` |
| `healthCheck()` | `Promise<boolean>` |
| `stats()` | `{ enabled, ready, breakerOpen, failures, status }` |
| `disconnect()` | fecha clientes |

- Circuit breaker: ~5 falhas seguidas → indisponível por ~5 s.
- `PREFIX = "cc:v1:"`.

## `backend/cache.js`
| Export | Assinatura |
|---|---|
| `cacheGet(chave)` | `Promise<valor \| null>` |
| `cacheSet(chave, valor, ttlSegundos)` | `Promise<void>` |
| `cacheDel(chave)` | `Promise<void>` |
| `cacheDelPattern(padrao)` | `Promise<void>` |
| `cacheWrap(chave, ttlSegundos, loader)` | `Promise<valor>` (single-flight) |

- Prefixo `cc:v1:`.
- `cacheWrap` compartilha a promessa em andamento por chave (single-flight).
- Fallback em memória: Map com TTL e limite de 1000 chaves.

## `backend/ratelimit.js`
| Export | Assinatura |
|---|---|
| `rateLimit({ chave, max, janelaSegundos })` | `{ permitido, restante, resetEmMs, contagem }` |
| `rateLimitPeek({ chave, max, janelaSegundos })` | mesmo formato, **sem incrementar** |
| `resetLimit(chave)` | `Promise<void>` |

- Janela deslizante com Lua atômica (sorted set).
- Fallback em memória quando Redis off/erro.
- `resetEmMs` usado no header `Retry-After`.

## `backend/queue.js`
| Export | Assinatura |
|---|---|
| `getQueue(nome)` | `Queue \| null` |
| `enqueue(nome, dados, opcoes)` | `Job \| null` |
| `addWebhookJob(dados, opcoes)` | `Job \| null` — `jobId` determinístico (`wh:<evento>`) |
| `addEmailJob` / `addReminderJob` / `addReportJob` | `Job \| null` |
| `closeQueues()` | `Promise<void>` |

- **Sem `QueueScheduler`** (removido no BullMQ v5).
- `defaultJobOptions`: `removeOnComplete: 100`, `removeOnFail: 500`, `attempts: 3`, backoff exponencial 2 s.
- `reportWorker` desligado neste sprint (item adiado).

## `backend/db.js`
| Export | Assinatura |
|---|---|
| `flush()` | `Promise<void>` — grava o pendente (graceful shutdown) |
| `syncAll()` | `Promise<void>` |
| `rev()` | revisão global (invalida caches) |

- Debounce **150 ms / teto 400 ms** em `salvar()`.
- Fast-path por coleção + `WeakMap` por linha.
- `writeCol` em chunks de **500** linhas.

## Provas mínimas
1. `REDIS_ENABLED=0`: app sobe; `node -e "require('./backend/cache')..."` → `ok`.
2. `REDIS_URL` em porta morta: app sobe em ≤ 2 s, sem exceção não tratada.
3. `REDIS_ENABLED=1`: `cacheGet/Set` funciona; restart não zera rate limit.
4. Redis derrubado: 0 5xx; cache/rate limit caem em memória.
5. Mesmo `jobId` enfileirado 2× processa 1×.
