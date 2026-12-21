document.addEventListener('DOMContentLoaded', function () {
  if (!saAuth.check()) return;

  var input = document.getElementById('input-email-conta');
  var btnBuscar = document.getElementById('btn-buscar-conta');
  var btnSair = document.getElementById('btn-sair');
  var box = document.getElementById('conta-resultado');
  var vazio = document.getElementById('conta-vazio');
  var contaAtual = null;

  if (btnSair) btnSair.addEventListener('click', function (e) { e.preventDefault(); saAuth.logout(); });

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function fmtData(v) {
    if (!v) return '—';
    try { return new Date(v).toLocaleString('pt-BR'); } catch (e) { return String(v); }
  }

  function badgeAtivo(on) {
    return on ? '<span class="sa-pill sa-pill-on">Ativo</span>' : '<span class="sa-pill sa-pill-off">Desativado</span>';
  }

  function render(conta) {
    contaAtual = conta;
    vazio.style.display = 'none';
    box.style.display = 'block';

    var lojas = (conta.lojas || []);
    var lojasHtml = !lojas.length
      ? '<div class="sa-conta-muted">Nenhuma loja vinculada a esta conta.</div>'
      : '<div class="sa-table-wrap"><table class="sa-table"><thead><tr><th>Loja</th><th>Cidade</th><th>Plano</th><th>Status assinatura</th><th>Acesso</th></tr></thead><tbody>' +
        lojas.map(function (l) {
          return '<tr>' +
            '<td>' + esc(l.name || '—') + '</td>' +
            '<td>' + esc([l.city, l.uf].filter(Boolean).join('/') || '—') + '</td>' +
            '<td>' + esc(l.plano || 'nenhum') + '</td>' +
            '<td><span class="badge badge-' + esc(l.status_assinatura || 'nenhum') + '">' + esc(l.status_assinatura || 'nenhum') + '</span></td>' +
            '<td>' + (l.acesso_liberado ? '<span class="sa-pill sa-pill-on">Liberado</span>' : '<span class="sa-pill sa-pill-off">Bloqueado</span>') + '</td>' +
          '</tr>';
        }).join('') + '</tbody></table></div>';

    box.innerHTML =
      '<div class="sa-section">' +
        '<div class="sa-section-header">Conta encontrada</div>' +
        '<div class="sa-section-body">' +
          '<div class="sa-conta-grid">' +
            '<div class="sa-conta-kv"><span class="k">Nome</span><span class="v">' + esc(conta.name || '—') + '</span></div>' +
            '<div class="sa-conta-kv"><span class="k">E-mail</span><span class="v">' + esc(conta.email || '—') + '</span></div>' +
            '<div class="sa-conta-kv"><span class="k">Tipo</span><span class="v">' + esc(conta.role || '—') + '</span></div>' +
            '<div class="sa-conta-kv"><span class="k">Criada em</span><span class="v">' + esc(fmtData(conta.created_at)) + '</span></div>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="sa-section">' +
        '<div class="sa-section-header">Benefícios da conta</div>' +
        '<div class="sa-section-body">' +
          '<div class="sa-beneficio-row">' +
            '<div class="sa-beneficio-info">' +
              '<div class="sa-beneficio-title">Conta grátis</div>' +
              '<div class="sa-conta-muted">Ignora cobrança e libera acesso para as lojas desta conta.</div>' +
              '<div style="margin-top:8px;">Status: <span id="lbl-free-status">' + badgeAtivo(!!conta.free_access) + '</span></div>' +
            '</div>' +
            '<label class="sa-switch">' +
              '<input type="checkbox" id="chk-free-access"' + (conta.free_access ? ' checked' : '') + '>' +
              '<span class="sa-switch-ui"></span>' +
            '</label>' +
          '</div>' +

          '<div class="sa-beneficio-row" style="margin-top:18px; align-items:flex-end;">' +
            '<div class="sa-beneficio-info" style="flex:1;">' +
              '<div class="sa-beneficio-title">Desconto exclusivo</div>' +
              '<div class="sa-conta-muted">Percentual aplicado nas cobranças mensal e anual desta conta.</div>' +
              '<div class="sa-desconto-row">' +
                '<input type="number" id="input-desconto" min="0" max="100" step="0.01" value="' + esc(conta.discount_percent == null ? 0 : conta.discount_percent) + '">' +
                '<span class="sa-desconto-sufixo">%</span>' +
                '<button class="sa-btn sa-btn-primary" id="btn-salvar-desconto">Salvar desconto</button>' +
                '<button class="sa-btn" id="btn-remover-desconto" type="button">Remover</button>' +
              '</div>' +
              '<div class="sa-conta-muted" id="lbl-desconto-atual" style="margin-top:8px;">Desconto atual: <strong>' + esc(conta.discount_percent || 0) + '%</strong></div>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="sa-section">' +
        '<div class="sa-section-header">Lojas da conta</div>' +
        '<div class="sa-section-body">' + lojasHtml + '</div>' +
      '</div>';

    bindAcoes();
  }

  function bindAcoes() {
    var chk = document.getElementById('chk-free-access');
    var btnSalvarDesc = document.getElementById('btn-salvar-desconto');
    var btnRemoverDesc = document.getElementById('btn-remover-desconto');
    if (chk) chk.addEventListener('change', function () { salvar({ free_access: !!chk.checked }); });
    if (btnSalvarDesc) btnSalvarDesc.addEventListener('click', function () {
      var v = document.getElementById('input-desconto').value;
      salvar({ discount_percent: v === '' ? 0 : Number(v) });
    });
    if (btnRemoverDesc) btnRemoverDesc.addEventListener('click', function () {
      document.getElementById('input-desconto').value = 0;
      salvar({ discount_percent: 0 });
    });
  }

  function buscar() {
    var email = (input.value || '').trim();
    if (!email) { showToast('Informe o gmail da conta.', 'error'); input.focus(); return; }
    btnBuscar.disabled = true;
    btnBuscar.textContent = 'Buscando...';
    fetch('/api/super-admin/conta?email=' + encodeURIComponent(email), { headers: saAuth.headers() })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) { saAuth.logout(); return null; }
        return res.json().then(function (data) { return { status: res.status, data: data }; });
      })
      .then(function (pack) {
        if (!pack) return;
        var data = pack.data || {};
        if (!data.ok) { showToast(data.error || 'Conta não encontrada.', 'error'); return; }
        render(data.data);
        showToast('Conta carregada.', 'success');
      })
      .catch(function () { showToast('Erro ao buscar conta.', 'error'); })
      .finally(function () { btnBuscar.disabled = false; btnBuscar.textContent = 'Buscar'; });
  }

  function salvar(patch) {
    if (!contaAtual) return;
    fetch('/api/super-admin/conta/' + encodeURIComponent(contaAtual.id), {
      method: 'PUT',
      headers: saAuth.headers(),
      body: JSON.stringify(patch)
    })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) { saAuth.logout(); return null; }
        return res.json();
      })
      .then(function (data) {
        if (!data) return;
        if (!data.ok) { showToast(data.error || 'Erro ao salvar.', 'error'); return; }
        render(data.data);
        showToast('Conta atualizada.', 'success');
      })
      .catch(function () { showToast('Erro ao salvar conta.', 'error'); });
  }

  btnBuscar.addEventListener('click', buscar);
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); buscar(); } });

  var qp = new URLSearchParams(window.location.search);
  var emailQ = qp.get('email');
  if (emailQ) { input.value = emailQ; buscar(); }
});
