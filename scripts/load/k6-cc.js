import http from 'k6/http';
import { check, sleep } from 'k6';

/* ============================================================
   Corte Comigo – scripts/load/k6-cc.js
   Teste de carga (k6) para comprovar a meta "aguenta 10k".

   Uso:
     k6 run -e BASE_URL=https://www.cortecomigo.shop scripts/load/k6-cc.js
   (para o teste realmente provar capacidade, rode contra staging/local
    com a base de 10k gerada por scripts/seed-10k.js)

   Critérios de aceite embutidos nos thresholds:
     - p95 <= 300ms
     - falhas (5xx/rede) < 1%
   ============================================================ */

const BASE = __ENV.BASE_URL || 'http://localhost:3000';

export const options = {
  scenarios: {
    usuarios: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '2m', target: 200 },
        { duration: '5m', target: 500 },
        { duration: '10m', target: 500 },
        { duration: '2m', target: 0 }
      ],
      gracefulRampDown: '30s'
    }
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<300']
  }
};

function rpc(method, args) {
  return http.post(BASE + '/api/rpc', JSON.stringify({ method: method, args: args }),
    { headers: { 'Content-Type': 'application/json' }, tags: { nome: method } });
}

export default function () {
  const r = Math.random();
  if (r < 0.60) {
    const res = http.get(BASE + '/public/catalogo.html', { tags: { nome: 'catalogo' } });
    check(res, { 'catalogo respondeu': x => x.status === 200 || x.status === 304 });
  } else if (r < 0.75) {
    const res = rpc('buscar', [{}]);
    check(res, { 'buscar respondeu': x => x.status === 200 || x.status === 400 });
  } else if (r < 0.90) {
    const res = rpc('listarLojasPublicas', []);
    check(res, { 'lojas publicas': x => x.status === 200 });
  } else {
    const res = http.get(BASE + '/health', { tags: { nome: 'health' } });
    check(res, { 'health ok': x => x.status === 200 || x.status === 503 });
  }
  sleep(1);
}
