# Rollback Redis (< 2 min)

Objetivo: voltar o site ao estado estavel sem Redis, sem perder disponibilidade.

## Gatilhos
- 5xx acima do limite, travamento, ou erros de conexao Redis impactando requests
- p95/p99 degradado apos ativar Redis
- falha no smoke pos-deploy

## Procedimento rapido (alvo < 2 min)
1. **Desativar Redis (fail-open)**
   - Definir `REDIS_ENABLED=0` no ambiente de producao.
   - Reiniciar o processo do app (deploy/restart da plataforma).
2. **Confirmar subida**
   - `GET /health` deve retornar 200 (DB ok).
   - `GET /health/redis` deve mostrar Redis desativado/indisponivel sem causar 5xx.
3. **Smoke**
   - Rodar: `BASE_URL=https://<seu-dominio> node scripts/smoke.js`
   - Esperado: todos verdes; webhook invalido retorna 4xx.

## Se o problema nao for Redis
1. Reverter para a tag/commit anterior estavel (ex.: `v3.1-redis` anterior / ultimo tag bom).
2. Redeploy.
3. Rodar smoke novamente.

## Validacao do rollback (obrigatoria)
- Tempo total < 2 min (do inicio ao smoke verde).
- `/health` = 200.
- Nenhum 5xx nos endpoints do smoke.
- Registrar horario, operador e motivo em incidente.

## Observacoes
- Redis e fail-open: app deve subir com `REDIS_ENABLED=0` mesmo sem `REDIS_URL`.
- Nunca commitar segredos (`REDIS_URL`, tokens). Usar apenas variaveis de ambiente.
- Apos estabilizar, investigar causa (latencia Postgres vs Node) antes de reativar `REDIS_ENABLED=1`.
