/* ============================================================
   Corte Comigo - super-admin/js/links-sa.js
   Listagem e CRUD de links de indicação.
   Abas: Links ativos / Links inativos.
   Ações: resultados, copiar, editar, ativar/desativar e excluir.
   Requer super-auth.js carregado antes.
   ============================================================ */

document.addEventListener('DOMContentLoaded', function () {
  'use strict';

  saAuth.check();

  var tbody = document.getElementById('tbody-links');
  var btnCriar = document.getElementById('btn-criar-link');
  var inputFiltro = document.getElementById('filtro-nome-link');
  var btnSair = document.getElementById('btn-sair');
  var modal = document.getElementById('modal-link');
  var form = document.getElementById('form-link');
  var tituloModal = document.getElementById('modal-link-titulo');
  var campoNome = document.getElementById('f-link-nome');
  var campoPct = document.getElementById('f-link-pct');
  var campoAtivo = document.getElementById('f-link-ativo');
  var wrapAtivo = document.getElementById('wrap-link-ativo');
  var btnFechar = document.getElementById('btn-fechar-modal');
  var btnSalvar = document.getElementById('btn-salvar-link');
  var abaAtivos = document.getElementById('tab-links-ativos');
  var abaInativos = document.getElementById('tab-links-inativos');
  var countAtivos = document.getElementById('count-links-ativos');
  var countInativos = document.getElementById('count-links-inativos');

  var editandoId = null;
  var todosLinks = [];
  var abaAtual = 'ativos';

  function normalizarTexto(v) {
    return String(v == null ? '' : v)
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function urlDoLink(link) {
    if (link && link.url) return link.url;
    return window.location.origin + '/?ref=' + encodeURIComponent((link && link.code) || '');
  }

  function brl(cents) {
    return (Number(cents || 0) / 100).toLocaleString('pt-BR', {
      style: 'currency', currency: 'BRL'
    });
  }

  function copiar(texto) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(texto).then(function () {
        showToast('Link copiado.');
      }).catch(function () {
        showToast('Não foi possível copiar o link.', 'error');
      });
      return;
    }
    var area = document.createElement('textarea');
    area.value = texto;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try { document.execCommand('copy'); showToast('Link copiado.'); }
    catch (e) { showToast('Não foi possível copiar o link.', 'error'); }
    document.body.removeChild(area);
  }

  function carregar() {
    tbody.innerHTML = '';
    var tr = document.createElement('tr');
    var td = document.createElement('td');
    td.colSpan = 6;
    td.className = 'sa-loading';
    td.textContent = 'Carregando...';
    tr.appendChild(td);
    tbody.appendChild(tr);

    fetch('/api/super-admin/links', { headers: saAuth.headers() })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) {
          saAuth.logout();
          return null;
        }
        return res.json();
      })
      .then(function (data) {
        if (!data) return;
        if (data.error) {
          showToast(data.error, 'error');
          return;
        }
        todosLinks = data.data || [];
        atualizarContadores();
        aplicarFiltro();
      })
      .catch(function () {
        showToast('Erro ao carregar links.', 'error');
      });
  }

  function atualizarContadores() {
    var ativos = 0;
    var inativos = 0;
    todosLinks.forEach(function (link) {
      if (link && link.active) ativos++;
      else inativos++;
    });
    if (countAtivos) countAtivos.textContent = String(ativos);
    if (countInativos) countInativos.textContent = String(inativos);
  }

  function aplicarFiltro() {
    var termo = normalizarTexto(inputFiltro ? inputFiltro.value : '');
    var daAba = todosLinks.filter(function (link) {
      return abaAtual === 'inativos' ? !(link && link.active) : !!(link && link.active);
    });
    var lista = termo
      ? daAba.filter(function (link) {
          return normalizarTexto(link && link.name).indexOf(termo) !== -1;
        })
      : daAba;
    renderizar(lista, !!termo);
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

  function botaoAcao(texto, classe, onClick) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = classe;
    btn.textContent = texto;
    btn.addEventListener('click', onClick);
    return btn;
  }

  function renderizar(links, temFiltro) {
    tbody.innerHTML = '';
    if (!links.length) {
      var textoVazio;
      if (temFiltro) {
        textoVazio = 'Nenhum link encontrado com esse nome.';
      } else if (abaAtual === 'inativos') {
        textoVazio = 'Nenhum link inativo. Use "Desativar" em um link ativo para movê-lo para cá.';
      } else {
        textoVazio = 'Nenhum link ativo. Crie um novo link ou reative um link inativo.';
      }
      tbody.appendChild(vazio(6, textoVazio));
      return;
    }

    links.forEach(function (link) {
      var tr = document.createElement('tr');

      var tdNome = document.createElement('td');
      tdNome.textContent = link.name;
      if (!link.active) {
        var badge = document.createElement('span');
        badge.className = 'badge badge-inativo';
        badge.textContent = 'inativo';
        badge.style.marginLeft = '8px';
        tdNome.appendChild(badge);
      }

      var tdLink = document.createElement('td');
      var code = document.createElement('code');
      code.className = 'links-url';
      code.textContent = urlDoLink(link);
      tdLink.appendChild(code);

      var tdQualificados = document.createElement('td');
      tdQualificados.textContent = String(Number(link.assinantes_qualificados) || 0);

      var tdGerado = document.createElement('td');
      tdGerado.textContent = brl(link.total_gerado_cents);

      var tdPendente = document.createElement('td');
      tdPendente.textContent = brl(link.comissao_pendente_cents);

      var tdAcoes = document.createElement('td');
      var acoes = document.createElement('div');
      acoes.className = 'links-acoes';

      acoes.appendChild(botaoAcao('Resultados', 'sa-btn sa-btn-ghost sa-btn-mini', function () {
        window.location.href = 'link.html?id=' + encodeURIComponent(link.id);
      }));
      if (link.active) {
        acoes.appendChild(botaoAcao('Copiar', 'sa-btn sa-btn-ghost sa-btn-mini', function () {
          copiar(urlDoLink(link));
        }));
      }
      acoes.appendChild(botaoAcao('Editar', 'sa-btn sa-btn-ghost sa-btn-mini', function () {
        abrirModal(link);
      }));
      acoes.appendChild(botaoAcao(link.active ? 'Desativar' : 'Reativar', 'sa-btn sa-btn-ghost sa-btn-mini', function (ev) {
        alternarAtivo(link, ev.currentTarget);
      }));
      acoes.appendChild(botaoAcao('Excluir', 'sa-btn sa-btn-ghost sa-btn-mini links-btn-excluir', function (ev) {
        excluirLink(link, ev.currentTarget);
      }));

      tdAcoes.appendChild(acoes);

      tr.appendChild(tdNome);
      tr.appendChild(tdLink);
      tr.appendChild(tdQualificados);
      tr.appendChild(tdGerado);
      tr.appendChild(tdPendente);
      tr.appendChild(tdAcoes);
      tbody.appendChild(tr);
    });
  }

  function alternarAtivo(link, btn) {
    var novoAtivo = !link.active;
    if (!novoAtivo && !window.confirm(
      'Desativar o link "' + link.name + '"?\n\n' +
      'Ele deixará de registrar visitas e será movido para Links inativos. ' +
      'Os resultados já registrados continuam disponíveis para consulta.'
    )) return;

    btn.disabled = true;
    var textoOriginal = btn.textContent;
    btn.textContent = novoAtivo ? 'Reativando...' : 'Desativando...';

    fetch('/api/super-admin/link/' + encodeURIComponent(link.id), {
      method: 'PUT',
      headers: Object.assign({ 'Content-Type': 'application/json' }, saAuth.headers()),
      body: JSON.stringify({ active: novoAtivo })
    })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) {
          saAuth.logout();
          return null;
        }
        return res.json();
      })
      .then(function (ret) {
        if (!ret) return;
        if (ret.error) {
          showToast(ret.error, 'error');
          btn.disabled = false;
          btn.textContent = textoOriginal;
          return;
        }
        showToast(novoAtivo
          ? 'Link reativado.'
          : 'Link desativado e movido para Links inativos.');
        carregar();
      })
      .catch(function () {
        showToast('Erro ao alterar o status do link.', 'error');
        btn.disabled = false;
        btn.textContent = textoOriginal;
      });
  }

  function excluirLink(link, btn) {
    if (!window.confirm(
      'Excluir DEFINITIVAMENTE o link "' + link.name + '"?\n\n' +
      'O link, as visitas, as atribuições e o histórico de comissões dele ' +
      'serão apagados do banco de dados. Essa ação não pode ser desfeita.'
    )) return;

    btn.disabled = true;
    btn.textContent = 'Excluindo...';

    fetch('/api/super-admin/link/' + encodeURIComponent(link.id), {
      method: 'DELETE',
      headers: saAuth.headers()
    })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) {
          saAuth.logout();
          return null;
        }
        return res.json();
      })
      .then(function (ret) {
        if (!ret) return;
        if (ret.error) {
          showToast(ret.error, 'error');
          btn.disabled = false;
          btn.textContent = 'Excluir';
          return;
        }
        showToast('Link excluído definitivamente.');
        carregar();
      })
      .catch(function () {
        showToast('Erro ao excluir o link.', 'error');
        btn.disabled = false;
        btn.textContent = 'Excluir';
      });
  }

  function abrirModal(link) {
    editandoId = link ? link.id : null;
    tituloModal.textContent = link ? 'Editar link' : 'Criar link';
    campoNome.value = link ? link.name : '';
    campoPct.value = link ? link.commission_pct : 20;
    campoAtivo.checked = link ? !!link.active : true;
    wrapAtivo.hidden = !link;
    btnSalvar.disabled = false;
    btnSalvar.textContent = 'Salvar link';
    // Garantir que os campos estejam sempre habilitados
    campoNome.disabled = false;
    campoPct.disabled = false;
    campoAtivo.disabled = false;
    modal.classList.add('show', 'modal-open');
    setTimeout(function () { campoNome.focus(); }, 30);
  }

  function fecharModal() {
    modal.classList.remove('show', 'modal-open');
    editandoId = null;
  }

  function salvar(ev) {
    ev.preventDefault();
    var nome = campoNome.value.trim();
    var pct = Number(campoPct.value);
    if (nome.length < 2) { showToast('Informe um nome para o link.', 'error'); return; }
    if (!isFinite(pct) || pct < 20 || pct > 30) {
      showToast('A comissão deve estar entre 20% e 30%.', 'error');
      return;
    }

    var corpo = { name: nome, commission_pct: pct };
    if (editandoId) corpo.active = campoAtivo.checked;
    var eraEdicao = !!editandoId;

    btnSalvar.disabled = true;
    btnSalvar.textContent = 'Salvando...';

    var url = editandoId ? '/api/super-admin/link/' + encodeURIComponent(editandoId) : '/api/super-admin/links';
    fetch(url, {
      method: editandoId ? 'PUT' : 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, saAuth.headers()),
      body: JSON.stringify(corpo)
    })
      .then(function (res) {
        if (res.status === 401 || res.status === 403) {
          saAuth.logout();
          return null;
        }
        return res.json().then(function (data) { return { res: res, data: data }; });
      })
      .then(function (ret) {
        if (!ret) return;
        if (ret.data.error) {
          showToast(ret.data.error, 'error');
          btnSalvar.disabled = false;
          btnSalvar.textContent = 'Salvar link';
          return;
        }
        fecharModal();
        showToast(eraEdicao ? 'Link atualizado.' : 'Link criado.');
        carregar();
      })
      .catch(function () {
        showToast('Erro ao salvar link.', 'error');
        btnSalvar.disabled = false;
        btnSalvar.textContent = 'Salvar link';
      });
  }

  function trocarAba(aba) {
    abaAtual = aba === 'inativos' ? 'inativos' : 'ativos';
    if (abaAtivos) {
      abaAtivos.classList.toggle('active', abaAtual === 'ativos');
      abaAtivos.setAttribute('aria-selected', abaAtual === 'ativos' ? 'true' : 'false');
    }
    if (abaInativos) {
      abaInativos.classList.toggle('active', abaAtual === 'inativos');
      abaInativos.setAttribute('aria-selected', abaAtual === 'inativos' ? 'true' : 'false');
    }
    aplicarFiltro();
  }

  if (abaAtivos) abaAtivos.addEventListener('click', function () { trocarAba('ativos'); });
  if (abaInativos) abaInativos.addEventListener('click', function () { trocarAba('inativos'); });
  if (btnCriar) btnCriar.addEventListener('click', function () { abrirModal(null); });
  if (btnFechar) btnFechar.addEventListener('click', fecharModal);
  if (inputFiltro) inputFiltro.addEventListener('input', aplicarFiltro);
  if (form) form.addEventListener('submit', salvar);
  if (modal) {
    modal.addEventListener('click', function (ev) {
      if (ev.target === modal) fecharModal();
    });
  }
  if (btnSair) {
    btnSair.addEventListener('click', function (ev) {
      ev.preventDefault();
      saAuth.logout();
    });
  }

  carregar();
});
