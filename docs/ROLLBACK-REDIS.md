# Rollback do Redis — Corte Comigo (sprint v3.1)

> Meta: **rollback em < 2 minutos**, sem perder dados. O app é fail-open:
> com `REDIS_ENABLED=0` ele sobe sem Redis e usa fallback em memória para
> cache e rate limit.

## Quando acionar

- `/health` fora do ar ou 5xx em massa após ligar `REDIS_ENABLED=1`.
- `/health/redis` com `ok:false`/`ready:false` persistente **e** erro de negócio
  (o simples fato de o Redis cair não deve gerar 5xx — cache/rate limit caem
  para memória automaticamente).
- Workers/filas travando o boot ou o event loop.
- Qualquer regressão funcional após o deploy do sprint.

## Procedimento (escolha o menor caminho)

### 1) Desligar o Redis sem trocar código (preferido — ~1 min)

1. No painel da Hostinger (hPanel → Node.js → Environment variables), definir:
   ```
   REDIS_ENABLED=0
   WORKERS_ENABLED=0
   ```
   (ou remover `REDIS_URL` se preferir; `REDIS_ENABLED=0` já basta)
2. Salvar e **reiniciar** o app (botão Restart do hPanel ou redeploy do commit atual).
3. Confirmar que o processo subiu e validar:
   - `GET /health` → **200** `{"ok":true}` (só depende do PostgreSQL)
   - `GET /health/redis` → **200** `{"enabled":false,"ready":false,...}` (estado visível, fallback em memória)
   - `node scripts/smoke.js` (com `BASE_URL` de produção) → **todos os checks verdes**

> Importante: o auto-deploy da Hostinger é disparado por **push no branch
> monitorado** (normalmente `main`), não por commit local. O restart pelo
> painel não precisa de push.

### 2) Reverter o código (se a flag sozinha não resolver — ~2 min)

1. `git revert <commit-do-sprint>` (ou fazer checkout da tag anterior, ex. `v3.0`).
2. Push no branch monitorado para disparar o auto-deploy — **respeitando a
   janela de congelamento da `main`** (só após a liberação do time).
3. Alternativa sem git: no painel da Hostinger, usar **redeploy do commit
   anterior** (Deployments/Redeploy) se disponível.
4. Rodar o smoke novamente e conferir `/health`, `/health/redis`, `/metrics`.

### 3) Validar sempre depois do rollback

```powershell
# local
$env:BASE_URL = "http://127.0.0.1:3000"; node scripts/smoke.js

# produção
$env:BASE_URL = "https://www.cortecomigo.shop"; node scripts/smoke.js
```

Critérios de rollback concluído:
- `/health` = 200;
- `/health/redis` = 200 mostrando `enabled:false` ou `ready:true`;
- smoke 6/6 verde;
- catálogo público, RPC de leitura, login e agendamento funcionando;
- nenhum log de `[rpc][ERR]` 5xx em massa.

## O que o rollback NÃO desfaz

- Dados já gravados no PostgreSQL (as migrations são aditivas; não há DROP).
- Chaves `cc:v1:*` no Redis (inofensivas; expiram pelo TTL).
- Jobs BullMQ já enfileirados (ficam parados enquanto `WORKERS_ENABLED=0`;
  com `REDIS_ENABLED=0` as filas ficam indisponíveis e o app segue sem elas).

## Prevenção / pós-incidente

- Manter Redis externo com `maxmemory-policy noeviction` e senha/TLS (`rediss://`).
- Monitorar `/metrics` (`cc_event_loop_lag_ms{quantile="0.99"}`,
  `cc_responses_5xx_total`) e `/health/redis`.
- Rodar `scripts/carga.js` (leve/pico/webhook) após mudanças relevantes.
- Registrar data/hora, commit revertido, sintoma e tempo de rollback no relatório
  do sprint.
