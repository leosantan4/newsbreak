// Login, project picker and project switcher of the single-address version. scripts/make_login.py puts this before the app.
(function () {
  'use strict';
  var HUB = '__HUB__';
  var STATIC_MAIN = __STATIC_MAIN__;
  var STORE = 'rastro_sessao', TAB = 'rastro_projeto';
  var realFetch = window.fetch.bind(window);

  function load() { try { return JSON.parse(localStorage.getItem(STORE)) || null; } catch (e) { return null; } }
  function save(s) { localStorage.setItem(STORE, JSON.stringify(s)); }
  function alive(t) { try { return JSON.parse(atob(t.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'))).exp > Date.now(); } catch (e) { return false; } }
  var S = load();
  if (S && !(S.token && alive(S.token))) S = null;
  // each tab remembers its own project, so two tabs can sit on two projects
  var wanted = sessionStorage.getItem(TAB) || (S && S.project);
  var project = S && (S.projects || []).filter(function (p) { return p.id === wanted; })[0];
  var activation = (location.hash.match(/^#ativar=([\w-]+)$/) || [])[1];

  function esc(t) { return String(t == null ? '' : t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function api(path, body) {
    var h = { 'Content-Type': 'application/json' };
    if (S) h['X-Access-Key'] = S.token;
    return realFetch(HUB + path, { method: body ? 'POST' : 'GET', headers: h, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) { var e = new Error(j.error || 'falhou'); e.status = r.status; throw e; } return j; }); });
  }
  var ERRORS = {
    codigo_invalido: 'Código de ativação errado.', codigo_usado: 'Esse código já foi usado. Peça um novo.',
    senha_curta: 'A senha precisa ter pelo menos 8 caracteres.', usuario_obrigatorio: 'Escreva um nome de usuário.',
    login_invalido: 'Usuário ou senha errados.', muitas_tentativas: 'Muitas tentativas. Espere 15 minutos.',
    nome_repetido: 'Já existe um projeto com esse nome.', nome_obrigatorio: 'Escreva o nome do projeto.'
  };
  function say(box, e) { box.querySelector('.gt-msg').textContent = ERRORS[e.message] || 'Sem conexão com o servidor. Tente de novo.'; }

  var style = document.createElement('style');
  style.textContent = '.gt-back{position:fixed;inset:0;z-index:9000;display:flex;align-items:center;justify-content:center;padding:20px;background:var(--bg);overflow-y:auto}' +
    '.gt-back.over{background:rgba(8,12,10,.55);backdrop-filter:blur(3px)}' +
    '.gt-box{width:min(380px,100%);max-height:calc(100vh - 40px);overflow-y:auto;background:var(--surface-raised);color:var(--ink);border:1px solid var(--line);border-radius:16px;padding:26px 24px;box-shadow:0 24px 70px -24px rgba(0,0,0,.45)}' +
    '.gt-box h2{margin:0 0 4px;font-size:19px}.gt-sub{color:var(--muted);font-size:13px;margin-bottom:16px;line-height:1.5}' +
    '.gt-box label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--muted);margin-bottom:10px}' +
    '.gt-box input{font:inherit;font-size:15px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--ink);width:100%;box-sizing:border-box}' +
    '.gt-btn{font:inherit;font-size:14px;width:100%;padding:11px 14px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--ink);cursor:pointer;margin-top:8px}' +
    '.gt-btn.main{background:var(--ink);color:var(--bg);border-color:var(--ink);font-weight:600}' +
    '.gt-proj{display:flex;justify-content:space-between;align-items:center;text-align:left;font-weight:600}' +
    '.gt-proj.on{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}.gt-proj small{font-weight:400;color:var(--muted)}' +
    '.gt-link{font:inherit;font-size:12.5px;background:none;border:0;color:var(--muted);cursor:pointer;text-decoration:underline;padding:6px 0;margin-top:8px}' +
    '.gt-row{display:flex;justify-content:space-between;gap:10px}.gt-msg{color:var(--bad);font-size:13px;min-height:18px;margin-top:8px}' +
    '.gt-switch{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;font:inherit;text-align:left;margin:0 0 14px;padding:8px 10px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--ink);cursor:pointer}' +
    '.gt-switch small{display:block;font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}.gt-switch b{font-size:13.5px}' +
    '.gt-switch .gt-ini{display:none}.shell.nav-collapsed .gt-switch{justify-content:center;padding:8px 0}.shell.nav-collapsed .gt-switch .gt-full,.shell.nav-collapsed .gt-switch .gt-caret{display:none}.shell.nav-collapsed .gt-switch .gt-ini{display:block;font-weight:700}';
  document.head.appendChild(style);

  function screen(html, over) {
    var old = document.querySelector('.gt-back'); if (old) old.remove();
    var back = document.createElement('div'); back.className = 'gt-back' + (over ? ' over' : '');
    back.innerHTML = '<div class="gt-box">' + html + '</div>';
    document.body.appendChild(back);
    var first = back.querySelector('input'); if (first) first.focus();
    return back;
  }

  function signedIn(j) {
    var keep = load() || {};
    S = { token: j.token, user: j.user, projects: j.projects, project: keep.project };
    save(S);
    sessionStorage.removeItem(TAB);
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    picker(false);
  }

  function loginScreen() {
    var box = screen('<h2>RASTRO</h2><div class="gt-sub">Entre pra escolher o projeto.</div><form>' +
      '<label>Usuário<input name="username" autocomplete="username" required></label>' +
      '<label>Senha<input name="password" type="password" autocomplete="current-password" required></label>' +
      '<button class="gt-btn main" type="submit">Entrar</button></form><div class="gt-msg"></div>' +
      '<button type="button" class="gt-link">Primeiro acesso ou esqueci a senha</button>');
    box.querySelector('form').addEventListener('submit', function (e) {
      e.preventDefault();
      var f = e.target; box.querySelector('.gt-msg').textContent = '';
      api('/auth/login', { user: f.username.value, password: f.password.value }).then(signedIn).catch(function (er) { say(box, er); });
    });
    box.querySelector('.gt-link').addEventListener('click', function () { setupScreen(''); });
  }

  function setupScreen(code) {
    var box = screen('<h2>Criar seu acesso</h2><div class="gt-sub">Escolha o usuário e a senha que você vai usar pra entrar.</div><form>' +
      (code ? '' : '<label>Código de ativação<input name="code" autocomplete="off" required></label>') +
      '<label>Usuário<input name="username" autocomplete="username" required></label>' +
      '<label>Senha (8 ou mais)<input name="password" type="password" autocomplete="new-password" required minlength="8"></label>' +
      '<label>Repita a senha<input name="again" type="password" autocomplete="new-password" required></label>' +
      '<button class="gt-btn main" type="submit">Criar acesso</button></form><div class="gt-msg"></div>' +
      '<button type="button" class="gt-link">Já tenho acesso</button>');
    box.querySelector('form').addEventListener('submit', function (e) {
      e.preventDefault();
      var f = e.target, msg = box.querySelector('.gt-msg');
      if (f.password.value !== f.again.value) { msg.textContent = 'As duas senhas estão diferentes.'; return; }
      msg.textContent = '';
      api('/auth/setup', { code: code || f.code.value, user: f.username.value, password: f.password.value }).then(signedIn).catch(function (er) { say(box, er); });
    });
    box.querySelector('.gt-link').addEventListener('click', loginScreen);
  }

  function enter(id) {
    sessionStorage.setItem(TAB, id);
    S.project = id; save(S);
    // a full reload, so nothing of the previous project stays in the page
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    location.reload();
  }

  // over = true when opened from inside the app
  function picker(over) {
    var list = (S && S.projects) || [];
    var box = screen('<h2>Projetos</h2><div class="gt-sub">Cada projeto tem as próprias contas, campanhas, links e números.</div>' +
      list.map(function (p) { return '<button type="button" class="gt-btn gt-proj' + (project && p.id === project.id ? ' on' : '') + '" data-id="' + esc(p.id) + '">' + esc(p.name) + (project && p.id === project.id ? '<small>aberto</small>' : '') + '</button>'; }).join('') +
      '<button type="button" class="gt-btn" data-new>+ Novo projeto</button><form hidden><label>Nome<input name="nome" maxlength="40" autocomplete="off" required></label><button class="gt-btn main" type="submit">Salvar</button></form>' +
      '<div class="gt-msg"></div><div class="gt-row"><span>' + (over && project ? '<button type="button" class="gt-link" data-close>Voltar</button> <button type="button" class="gt-link" data-rename>Renomear o aberto</button>' : '') + '</span><button type="button" class="gt-link" data-out>Sair</button></div>', over);
    var form = box.querySelector('form'), renaming = false;
    box.querySelectorAll('[data-id]').forEach(function (b) {
      b.addEventListener('click', function () { if (over && project && b.dataset.id === project.id) box.remove(); else enter(b.dataset.id); });
    });
    box.querySelector('[data-new]').addEventListener('click', function () { renaming = false; form.hidden = false; form.nome.value = ''; form.nome.focus(); });
    var rn = box.querySelector('[data-rename]');
    if (rn) rn.addEventListener('click', function () { renaming = true; form.hidden = false; form.nome.value = project.name; form.nome.select(); });
    var cl = box.querySelector('[data-close]');
    if (cl) cl.addEventListener('click', function () { box.remove(); });
    box.querySelector('[data-out]').addEventListener('click', logout);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var name = form.nome.value;
      api(renaming ? '/auth/projects/rename' : '/auth/projects', renaming ? { id: project.id, name: name } : { name: name }).then(function (j) {
        S.projects = j.projects; save(S);
        if (renaming) location.reload(); else enter(j.project.id);
      }).catch(function (er) { say(box, er); });
    });
  }

  function logout() { localStorage.removeItem(STORE); sessionStorage.removeItem(TAB); location.reload(); }

  if (!S || !project) {
    window.RASTRO = null;
    if (S && !activation) {
      api('/auth/projects').then(function (j) { S.projects = j.projects; save(S); picker(false); })
        .catch(function (e) { if (e.status === 401) { S = null; loginScreen(); } else picker(false); });
    } else {
      S = null;
      if (activation) setupScreen(activation);
      else api('/auth/status').then(function (j) { if (j.configured) loginScreen(); else setupScreen(''); }).catch(loginScreen);
    }
    return;
  }

  var main = project.id === 'main';
  var accounts = main ? STATIC_MAIN : [];
  window.RASTRO = {
    api: HUB + '/p/' + project.id,
    token: S.token,
    prefix: main ? 'nb_' : project.id === 'pareto' ? 'pc_' : 'p_' + project.id + '_',
    accounts: accounts,
    emptyData: function () { var d = {}; accounts.forEach(function (a) { d[a.key] = {}; }); return d; },
    dataUrl: main ? '__MAIN_DATA__' : './empty.json'
  };
  sessionStorage.setItem(TAB, project.id);
  document.title = 'RASTRO · ' + project.name;

  // every request to the project carries the session; if the session is no longer good, go back to the login
  var checking = false;
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.indexOf(HUB + '/p/') !== 0) return realFetch(input, init);
    init = Object.assign({}, init);
    var h = new Headers(init.headers || (typeof input !== 'string' && input.headers) || {});
    if (!h.has('X-Access-Key')) h.set('X-Access-Key', S.token);
    init.headers = h;
    return realFetch(input, init).then(function (r) {
      if (r.status === 401 && !checking) {
        checking = true;
        api('/auth/projects').then(function () { checking = false; }).catch(function (e) { if (e.status === 401) logout(); else checking = false; });
      }
      return r;
    });
  };

  var nav = document.getElementById('sidenav'), brand = nav && nav.querySelector('.sidenav-brand');
  if (brand) {
    var sw = document.createElement('button');
    sw.type = 'button'; sw.className = 'gt-switch'; sw.title = 'Trocar de projeto: ' + project.name;
    sw.innerHTML = '<span class="gt-full"><small>Projeto</small><b>' + esc(project.name) + '</b></span><span class="gt-caret">▾</span><span class="gt-ini">' + esc(project.name.charAt(0).toUpperCase()) + '</span>';
    sw.addEventListener('click', function () {
      api('/auth/projects').then(function (j) {
        if (!j.projects.some(function (p) { return p.id === project.id; })) j.projects.push(project); // just created, list not spread yet
        S.projects = j.projects; save(S);
      }).catch(function () {}).then(function () { picker(true); });
    });
    brand.insertAdjacentElement('afterend', sw);
  }
})();
