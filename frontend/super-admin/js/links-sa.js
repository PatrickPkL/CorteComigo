/* ============================================================
   Corte Comigo – super-admin/js/links-sa.js
   Listagem e CRUD de links de indicação.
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

  var editandoId = null;
  var todosLinks = [];

  function normalizarTexto(v) {
    return String(v == null ? '' : v)
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function urlDoLink(link) {
    if (link && link.url) return link.url;
    return window.location.origin + '/?ref=' + encodeURIComponent((link && link.code) || '');
  }

  function dataBR(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('pt-BR');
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
    td.colSpan = 4;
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
        aplicarFiltro();
      })
      .catch(function () {
        showToast('Erro ao carregar links.', 'error');
      });
  }

  function aplicarFiltro() {
    var termo = normalizarTexto(inputFiltro ? inputFiltro.value : '');
    var lista = termo
      ? todosLinks.filter(function (link) {
          return normalizarTexto(link && link.name).indexOf(termo) !== -1;
        })
      : todosLinks;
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

  function renderizar(links, temFiltro) {
    tbody.innerHTML = '';
    if (!links.length) {
      tbody.appendChild(vazio(4, temFiltro
        ? 'Nenhum link encontrado com esse nome.'
        : 'Nenhum link criado ainda.'));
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

      var tdAcoes = document.createElement('td');
      var acoes = document.createElement('div');
      acoes.className = 'links-acoes';

      var btnVer = document.createElement('button');
      btnVer.type = 'button';
      btnVer.className = 'sa-btn sa-btn-ghost sa-btn-mini';
      btnVer.textContent = 'Resultados';
      btnVer.addEventListener('click', function () {
        window.location.href = 'link.html?id=' + encodeURIComponent(link.id);
      });

      var btnCopiar = document.createElement('button');
      btnCopiar.type = 'button';
      btnCopiar.className = 'sa-btn sa-btn-ghost sa-btn-mini';
      btnCopiar.textContent = 'Copiar';
      btnCopiar.addEventListener('click', function () { copiar(urlDoLink(link)); });

      var btnEditar = document.createElement('button');
      btnEditar.type = 'button';
      btnEditar.className = 'sa-btn sa-btn-ghost sa-btn-mini';
      btnEditar.textContent = 'Editar';
      btnEditar.addEventListener('click', function () { abrirModal(link); });

      acoes.appendChild(btnVer);
      acoes.appendChild(btnCopiar);
      acoes.appendChild(btnEditar);
      tdAcoes.appendChild(acoes);

      tr.appendChild(tdNome);
      tr.appendChild(tdLink);
      tr.appendChild(tdQualificados);
      tr.appendChild(tdAcoes);
      tbody.appendChild(tr);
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
