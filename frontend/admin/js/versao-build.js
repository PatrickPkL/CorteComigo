/* Só para diagnóstico: mostra qual build está no ar. */
fetch('/api/versao', { cache: 'no-store' })
  .then(r => r.ok ? r.json() : null)
  .then(v => {
    if (!v || !v.versao) return;
    const el = document.getElementById('cc-build');
    if (el) el.textContent = 'build ' + v.versao + (v.deploy ? ' · deploy ' + String(v.deploy).slice(0, 16).replace('T', ' ') : '');
  })
  .catch(() => {});
