/* ============================================================
   Corte Comigo - super-admin/js/link-detalhe.js
   Resultados, planos assinados, cadastros e comissões de um link.
   Requer super-auth.js carregado antes.
   ============================================================ */

document.addEventListener('DOMContentLoaded', function () {
  'use strict';

  saAuth.check();

  var linkId = new URLSearchParams(window.location.search).get('id');
  var btnSair = document.getElementById('btn-sair');
  var btnPagar = document.getElementById('btn-pagar-pendentes');
  var btnCopiar = document.getElementById('btn-copiar-url');
  var btnAlternar = document.getElementById('btn-alternar-link');
  var btnExcluir = document.getElementById('btn-excluir-link');
  var linkAtual = null;
  var urlAtual = '';

  function brl(cents) {
    return (Number(cents || 0) / 100).toLocaleString('pt-BR', {
      style: 'currency', currency: 'BRL'
    });
  }

  function dataHora(iso) {
    if (!iso) return '-';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '-';
    return d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  }

  function urlDoLink(code) {
    return window.location.origin + '/?ref=' + encodeURIComponent(code);
  }

  function vazio(colSpan, texto) {
    var tr = document.createElement('tr');
    var td = document.createElement('td');
    td.colSpan = colSpan;
    td.textContent = texto;
    td.style.textAlign = 'center';
    td.style.color = '#888';
    td.style.padding = '32px 0';
    tr.appendChild(td);
    return tr;
  }

  function copiar() {
    if (!urlAtual) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(urlAtual).then(function () {
        showToast('Link copiado.');
      }).catch(function () { showToast('Não foi possível copiar.', 'error'); });
      return;
    }
    var area = document.createElement('textarea');
    area.value = urlAtual;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try { document.execCommand('copy'); showToast('Link copiado.'); }
    catch (e) { showToast('Não foi possível copiar.', 'error'); }
    document.body.removeChild(area);
  }

  function carregar() {
    if (!linkId) {
      showToast('Link não informado.', 'error');
      return;
    }
    fetch('/api/super-admin/link/' + encodeURIComponent(linkId) + '/resultados', {
      headers: saAuth.headers()
    })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) {
          saAuth.logout();
          return null;
        }
        if (res.status === 404) {
          showToast('Link não encontrado.', 'error');
          return null;
        }
        return res.json();
      })
      .then(function (ret) {
        if (!ret) return;
        if (ret.error) { showToast(ret.error, 'error'); return; }
        renderizar(ret.data);
      })
      .catch(function () {
        showToast('Erro ao carregar resultados.', 'error');
      });
  }

  function renderizar(dados) {
    var link = dados.link || {};
    var resumo = dados.resumo || {};
    linkAtual = link;
    urlAtual = link.url || urlDoLink(link.code);

    document.title = link.name + ' · Links · Corte Comigo';
    document.getElementById('link-titulo').textContent = link.name || 'Link';
    document.getElementById('link-url').textContent = urlAtual;
    document.getElementById('link-status').textContent =
      (link.active ? 'Link ativo' : 'Link inativo') +
      ' — comissão de ' + String(link.commission_pct).replace('.', ',') + '%';

    document.getElementById('stat-visitas').textContent = resumo.visitas || 0;
    document.getElementById('stat-visitantes').textContent = resumo.visitantes_unicos || 0;
    document.getElementById('stat-cadastros').textContent =
      resumo.assinantes_qualificados != null ? resumo.assinantes_qualificados : (resumo.cadastros || 0);
    document.getElementById('stat-pagamentos').textContent = resumo.pagamentos_qualificados || 0;
    document.getElementById('stat-gerado').textContent = brl(resumo.total_gerado_cents);
    document.getElementById('stat-pendentes').textContent = brl(resumo.pendentes_cents);
    document.getElementById('stat-devido').textContent = brl(
      resumo.total_comissao_cents != null ? resumo.total_comissao_cents : resumo.total_devido_cents);
    document.getElementById('stat-pagas').textContent = brl(resumo.pagas_cents);
    document.getElementById('stat-canceladas').textContent = brl(resumo.canceladas_cents);

    if (btnAlternar) {
      btnAlternar.disabled = false;
      btnAlternar.textContent = link.active ? 'Desativar link' : 'Reativar link';
    }
    if (btnExcluir) {
      btnExcluir.disabled = false;
      btnExcluir.textContent = 'Excluir link';
    }
    if (btnPagar) {
      btnPagar.disabled = !(resumo.pendentes_cents > 0);
      btnPagar.textContent = resumo.pendentes_cents > 0
        ? 'Marcar ' + brl(resumo.pendentes_cents) + ' como pagas'
        : 'Sem pendências';
    }

    renderPlanos(dados.planos || []);
    renderCadastros(dados.cadastros || []);
    renderComissoes(dados.comissoes || []);
  }

  function renderPlanos(lista) {
    var tbody = document.getElementById('tbody-planos');
    if (!tbody) return;
    tbody.innerHTML = '';
    if (!lista.length) {
      tbody.appendChild(vazio(7, 'Nenhum plano disponível para este link.'));
      return;
    }
    lista.forEach(function (p) {
      var tr = document.createElement('tr');

      var tdPlano = document.createElement('td');
      tdPlano.textContent = p.plano_nome || '-';

      var tdAssinantes = document.createElement('td');
      var qtdAssinantes = Number(p.assinantes) || 0;
      tdAssinantes.textContent = String(qtdAssinantes);
      if (p.qualificados != null || p.em_carencia != null) {
        tdAssinantes.setAttribute('title',
          (Number(p.qualificados) || 0) + ' qualificado(s) + ' +
          (Number(p.em_carencia) || 0) + ' em carência de 7 dias');
      }

      var tdPagamentos = document.createElement('td');
      tdPagamentos.textContent = String(Number(p.pagamentos) || 0);

      var tdFaturamento = document.createElement('td');
      tdFaturamento.textContent = brl(p.faturamento_cents);

      var tdComissao = document.createElement('td');
      tdComissao.textContent = brl(p.comissao_cents);

      var tdPendente = document.createElement('td');
      tdPendente.textContent = brl(p.pendente_cents);

      var tdPaga = document.createElement('td');
      tdPaga.textContent = brl(p.paga_cents);

      tr.appendChild(tdPlano);
      tr.appendChild(tdAssinantes);
      tr.appendChild(tdPagamentos);
      tr.appendChild(tdFaturamento);
      tr.appendChild(tdComissao);
      tr.appendChild(tdPendente);
      tr.appendChild(tdPaga);
      tbody.appendChild(tr);
    });
  }

  function renderCadastros(lista) {
    var tbody = document.getElementById('tbody-cadastros');
    tbody.innerHTML = '';
    if (!lista.length) {
      tbody.appendChild(vazio(7, 'Nenhum assinante qualificado por este link ainda. O assinante entra após 7 dias do pagamento.'));
      return;
    }
    lista.forEach(function (c) {
      var tr = document.createElement('tr');

      var tdLoja = document.createElement('td');
      tdLoja.textContent = c.loja_nome || '-';

      var tdDono = document.createElement('td');
      tdDono.textContent = c.dono_nome || '-';
      if (c.dono_email) {
        var email = document.createElement('div');
        email.className = 'sa-data';
        email.textContent = c.dono_email;
        tdDono.appendChild(email);
      }

      var tdPlano = document.createElement('td');
      tdPlano.textContent = c.plano_nome || '-';

      var tdValor = document.createElement('td');
      tdValor.textContent = brl(c.valor_pago_cents);

      var tdPago = document.createElement('td');
      tdPago.className = 'sa-data';
      tdPago.textContent = dataHora(c.pago_em);

      var tdQualificado = document.createElement('td');
      tdQualificado.className = 'sa-data';
      tdQualificado.textContent = dataHora(c.qualificado_em);

      var tdStatus = document.createElement('td');
      var badge = document.createElement('span');
      badge.className = 'badge badge-paga';
      badge.textContent = 'qualificado';
      tdStatus.appendChild(badge);

      tr.appendChild(tdLoja);
      tr.appendChild(tdDono);
      tr.appendChild(tdPlano);
      tr.appendChild(tdValor);
      tr.appendChild(tdPago);
      tr.appendChild(tdQualificado);
      tr.appendChild(tdStatus);
      tbody.appendChild(tr);
    });
  }

  function renderComissoes(lista) {
    var tbody = document.getElementById('tbody-comissoes');
    tbody.innerHTML = '';
    if (!lista.length) {
      tbody.appendChild(vazio(8, 'Nenhuma comissão gerada ainda.'));
      return;
    }
    lista.forEach(function (c) {
      var tr = document.createElement('tr');

      var tdLoja = document.createElement('td');
      tdLoja.textContent = c.loja_nome || '-';
      var tdPlano = document.createElement('td');
      tdPlano.textContent = c.plano_nome || '-';
      var tdBase = document.createElement('td');
      tdBase.textContent = brl(c.valor_base_cents);
      var tdPct = document.createElement('td');
      tdPct.textContent = String(c.percentual).replace('.', ',') + '%';
      var tdValor = document.createElement('td');
      tdValor.textContent = brl(c.valor_cents);
      var tdStatus = document.createElement('td');
      var badge = document.createElement('span');
      badge.className = 'badge badge-' + c.status;
      badge.textContent = c.status;
      tdStatus.appendChild(badge);
      var tdPago = document.createElement('td');
      tdPago.className = 'sa-data';
      tdPago.textContent = c.pago_em ? dataHora(c.pago_em) : '-';
      if (c.pago_por) {
        var por = document.createElement('div');
        por.textContent = c.pago_por;
        tdPago.appendChild(por);
      }
      var tdAcoes = document.createElement('td');
      if (c.status === 'pendente') {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sa-btn sa-btn-ghost sa-btn-mini';
        btn.textContent = 'Marcar paga';
        btn.addEventListener('click', function () { marcarPaga(c.id, btn); });
        tdAcoes.appendChild(btn);
      } else {
        tdAcoes.textContent = '-';
      }

      tr.appendChild(tdLoja);
      tr.appendChild(tdPlano);
      tr.appendChild(tdBase);
      tr.appendChild(tdPct);
      tr.appendChild(tdValor);
      tr.appendChild(tdStatus);
      tr.appendChild(tdPago);
      tr.appendChild(tdAcoes);
      tbody.appendChild(tr);
    });
  }

  function marcarPaga(id, btn) {
    btn.disabled = true;
    btn.textContent = 'Salvando...';
    fetch('/api/super-admin/comissao/' + encodeURIComponent(id), {
      method: 'PUT',
      headers: Object.assign({ 'Content-Type': 'application/json' }, saAuth.headers()),
      body: JSON.stringify({})
    })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) { saAuth.logout(); return null; }
        return res.json();
      })
      .then(function (ret) {
        if (!ret) return;
        if (ret.error) { showToast(ret.error, 'error'); btn.disabled = false; btn.textContent = 'Marcar paga'; return; }
        showToast('Comissão marcada como paga.');
        carregar();
      })
      .catch(function () {
        showToast('Erro ao marcar comissão.', 'error');
        btn.disabled = false;
        btn.textContent = 'Marcar paga';
      });
  }

  function pagarPendentes() {
    if (!linkId) return;
    if (!window.confirm('Confirmar que você JÁ PAGOU (PIX manual) todas as comissões pendentes deste link?\n\nIsso apenas registra as comissões como pagas no sistema.')) return;
    btnPagar.disabled = true;
    var texto = btnPagar.textContent;
    btnPagar.textContent = 'Registrando...';
    fetch('/api/super-admin/link/' + encodeURIComponent(linkId) + '/comissoes/pagar', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, saAuth.headers()),
      body: JSON.stringify({})
    })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) { saAuth.logout(); return null; }
        return res.json();
      })
      .then(function (ret) {
        if (!ret) return;
        if (ret.error) {
          showToast(ret.error, 'error');
          btnPagar.disabled = false;
          btnPagar.textContent = texto;
          return;
        }
        var qtd = (ret.data && ret.data.quantidade) || 0;
        var total = (ret.data && ret.data.total_cents) || 0;
        var aguardando = (ret.data && ret.data.aguardando_carencia) || 0;
        var msg = qtd + ' comissão(ões) marcada(s) como paga(s)' +
          (total ? ' (' + brl(total) + ')' : '') + '.';
        if (aguardando > 0) msg += ' ' + aguardando + ' aguardando o prazo de reembolso.';
        showToast(msg);
        carregar();
      })
      .catch(function () {
        showToast('Erro ao registrar pagamento das comissões.', 'error');
        btnPagar.disabled = false;
        btnPagar.textContent = texto;
      });
  }

  function alternarLink() {
    if (!linkAtual) return;
    var novoAtivo = !linkAtual.active;
    if (!novoAtivo && !window.confirm(
      'Desativar o link "' + linkAtual.name + '"?\n\n' +
      'Ele deixará de registrar visitas e será movido para Links inativos. ' +
      'Os resultados já registrados continuam disponíveis.'
    )) return;
    btnAlternar.disabled = true;
    var texto = btnAlternar.textContent;
    btnAlternar.textContent = novoAtivo ? 'Reativando...' : 'Desativando...';
    fetch('/api/super-admin/link/' + encodeURIComponent(linkAtual.id), {
      method: 'PUT',
      headers: Object.assign({ 'Content-Type': 'application/json' }, saAuth.headers()),
      body: JSON.stringify({ active: novoAtivo })
    })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) { saAuth.logout(); return null; }
        return res.json();
      })
      .then(function (ret) {
        if (!ret) return;
        if (ret.error) {
          showToast(ret.error, 'error');
          btnAlternar.disabled = false;
          btnAlternar.textContent = texto;
          return;
        }
        showToast(novoAtivo ? 'Link reativado.' : 'Link desativado e movido para Links inativos.');
        carregar();
      })
      .catch(function () {
        showToast('Erro ao alterar o status do link.', 'error');
        btnAlternar.disabled = false;
        btnAlternar.textContent = texto;
      });
  }

  function excluirLinkAtual() {
    if (!linkAtual) return;
    if (!window.confirm(
      'Excluir DEFINITIVAMENTE o link "' + linkAtual.name + '"?\n\n' +
      'O link, as visitas, as atribuições e o histórico de comissões dele ' +
      'serão apagados do banco de dados. Essa ação não pode ser desfeita.'
    )) return;
    btnExcluir.disabled = true;
    btnExcluir.textContent = 'Excluindo...';
    fetch('/api/super-admin/link/' + encodeURIComponent(linkAtual.id), {
      method: 'DELETE',
      headers: saAuth.headers()
    })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) { saAuth.logout(); return null; }
        return res.json();
      })
      .then(function (ret) {
        if (!ret) return;
        if (ret.error) {
          showToast(ret.error, 'error');
          btnExcluir.disabled = false;
          btnExcluir.textContent = 'Excluir link';
          return;
        }
        showToast('Link excluído definitivamente.');
        window.location.href = 'links.html';
      })
      .catch(function () {
        showToast('Erro ao excluir o link.', 'error');
        btnExcluir.disabled = false;
        btnExcluir.textContent = 'Excluir link';
      });
  }

  if (btnCopiar) btnCopiar.addEventListener('click', copiar);
  if (btnPagar) btnPagar.addEventListener('click', pagarPendentes);
  if (btnAlternar) btnAlternar.addEventListener('click', alternarLink);
  if (btnExcluir) btnExcluir.addEventListener('click', excluirLinkAtual);
  if (btnSair) {
    btnSair.addEventListener('click', function (ev) {
      ev.preventDefault();
      saAuth.logout();
    });
  }

  carregar();
});
