# Baseline de carga (local)

- Data: 2026-12-22T22:44:13.736Z
- Ambiente: Windows local (repo C:UsersUserProjetosCorteCerto, branch obs-carga)
- Comando alvo do plano: `npx autocannon -c 10 -d 60 -R 50 http://localhost:3000/api/versao`
- Status: **NAO EXECUTADO** (servidor local nao estava em execucao neste workspace; baseline precisa rodar contra instancia ativa)

## Como reproduzir
1. Subir app: `npm run dev`
2. Em outro terminal: `npx -y autocannon -c 10 -d 60 -R 50 http://localhost:3000/api/versao`
3. Colar p50/p95/p99, RPS, erros e timeouts neste arquivo.

## Nota
Baseline real deve ser capturado antes da integracao/deploy do sprint para comparacao justa.
