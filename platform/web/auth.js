import {main, modal, html, icon, symbol, dialog, message, notice, submit, art, gameURL} from './ui.js';
import {lobby} from './catalog.js';
import {historyPage} from './history.js';
import {adminPage} from './admin.js';

const topbar = document.querySelector('.topbar');
const catalog = new Map();
let home = '/';

function readEntry() {
  const params = new URLSearchParams(location.hash.slice(1));
  const state = location.hash ? null : history.state;
  const entry = {
    invite: location.pathname === '/invite' || params.has('invite') || Boolean(state?.ticket),
    ticket: params.get('invite') ?? state?.ticket,
    code: params.get('register') ?? state?.code,
    gameTarget: /^#(?:join|replay|resume)(?:=|$)/.test(location.hash) ? location.hash : state?.gameTarget,
    action: ['#password','#codes'].includes(location.hash) ? location.hash.slice(1) : null,
    reason: new URLSearchParams(location.search).get('reason')
  };
  // Keep reloads working without leaving the secret in the address bar.
  if (location.hash || entry.reason) {
    const search=new URLSearchParams(location.search);
    search.delete('reason');
    history.replaceState({ticket:entry.ticket,code:entry.code,gameTarget:entry.gameTarget},'',location.pathname+(search.size?'?'+search:''));
  }
  return entry;
}
const entry = readEntry();
let user, game, room, expiry, refreshLobby;
let draft = {};
let revision = null;

function setSession(state) {
  user = state.user;
  revision = user ? state.revision : 'anonymous';
}

function sessionChanged() {
  revision = null;
  user = null;
  clearTimeout(expiry);
  modal.close();
  setHeader('登录信息已更新');
  panel('<h1>登录信息已更新</h1><button class="primary" data-action="reload">刷新页面</button>');
}

function clearEntry() {
  history.replaceState(null, '', location.pathname+location.search);
  entry.ticket = entry.code = null;
  draft = {};
  clearTimeout(expiry);
}

window.addEventListener('hashchange', () => {
  if (/^#(invite|register)=/.test(location.hash)) location.reload();
});

async function request(path, data) {
  // The shared cookie may already belong to a different tab's new account.
  const expected = revision;
  const headers = path === 'me' ? {} : { 'X-Page-Session': expected };
  if (data) headers['Content-Type'] = 'application/json';
  const response = await fetch('/_hub/' + path, {
    credentials: 'same-origin', cache: 'no-store', mode: 'same-origin', headers,
    ...(data && { method: 'POST', body: JSON.stringify(data) })
  });
  const result = await response.json();
  if (path !== 'me' && revision !== expected) throw new Error('Stale session');
  if (response.status === 401 && ['replaced','expired','logout','removed'].includes(result.code)) {
    sessionChanged();
  }
  if (!response.ok) throw Object.assign(new Error(), { result, status: response.status });
  return result;
}

function field(name, label, autocomplete, {value, placeholder, password = false} = {}) {
  const id = 'field-' + name;
  return `<div class="field${password ? ' secret' : ''}">
    <label for="${id}">${label}</label>
    <input id="${id}" name="${name}" type="${password ? 'password' : 'text'}" required
      autocomplete="${autocomplete}" autocapitalize="none" spellcheck="false"
      placeholder="${html(placeholder)}" value="${html(value)}">
    ${password ? `<button type="button" class="show" aria-label="显示${label}" aria-pressed="false">
      ${icon('M2 12Q12 -3 22 12Q12 27 2 12ZM15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0')}</button>` : ''}
  </div>`;
}
const nickname = value => field('name', '昵称', 'nickname', {value, placeholder:'1–10 个字符'});
const newPassword = () => field('password', '新密码', 'new-password', {password:true, placeholder:'10–128 个字符'});
function go(key) {
  if(!revision || main.getAttribute('aria-busy')==='true')return;
  if(key==='codes') return invitations();
  if(key==='logout') return signOut();
  const paths = {home,history:home+'history',admin:home+'admin'};
  if (paths[key]) return location.assign(paths[key]);
  if (location.pathname === '/account') {
    if (key==='password') password();
    else main.querySelector('[data-action=edit-name]')?.focus();
    return;
  }
  location.assign('/account'+(key==='password'?'#password':''));
}
function setHeader(title, page='auth') {
  document.title = title + ' · GameDock';
  document.documentElement.dataset.page = page;
  const front = page==='auth' && !game;
  document.documentElement.classList.toggle('front', front);
  main.removeAttribute('aria-busy');
  topbar.hidden = front;
  const member = page!=='auth' && user;
  const pages = member && !user.guest ? [
    ['lobby','游戏',home],['rooms','房间',home+'rooms'],['history','战绩',home+'history']
  ] : [];
  if (member && user.owner) pages.push(['admin','管理',home+'admin']);
  const nav = pages.map(([key,label,url])=>{
    const item=document.createElement('a');
    item.textContent=label;
    item.href=url;
    if(key===page) item.setAttribute('aria-current','page');
    return item;
  });
  window.DockHeader.mount({host:topbar,user:member,home,nav,title:catalog.get(game)?.name,navigate:go});
}

function panel(content,mode='') {
  const app = catalog.get(game);
  const illustration = app ? art(app) : '<div class="wordmark">'+window.DockHeader.logo.replaceAll('gd-mark','auth-mark')+'</div>';
  main.innerHTML = `<div class="panel ${mode}">
    <div class="cover" data-art="${html(app?.art || 'dock')}">${illustration}</div>
    <section class="sheet stack">${content}</section></div>`;
}

function renderPage() {
  const route = location.pathname;
  if ((user.guest && route !== '/history') || route === '/account') return account();
  if (game && ['/rooms','/history','/admin'].includes(route)) return location.replace(home+route.slice(1));
  const context = {user,catalog,request};
  if (!game && route === '/rooms') {
    setHeader('房间','rooms');
    refreshLobby = lobby(context, true);
    return;
  }
  if (!game && route === '/history') {
    setHeader('我的战绩','history');
    return historyPage(context);
  }
  if (!game && route === '/admin') {
    if (!user.owner || user.guest) return location.replace(home);
    setHeader('管理','admin');
    return adminPage(context);
  }
  if (game) {
    // Preserve the requested game screen after signing in (including an invited seat).
    const path = route==='/invite' ? '/' : route;
    history.replaceState(null,'',path+location.search+(entry.gameTarget || ''));
    return location.reload();
  }
  setHeader('游戏大厅','lobby');
  refreshLobby = lobby(context);
}

function keepDraft() {
  const previous=main.querySelector('form');
  if (previous) {
    for(const key of ['code','name','username']) {
      const input=previous.elements.namedItem(key);
      if(input) draft[key]=input.value;
    }
  }
}

function credentials(register = false) {
  return `<div class="fields">
    ${register ? field('code','邀请码','off',{value:draft.code ?? entry.code,placeholder:'16 位邀请码'}) + nickname(draft.name) : ''}
    ${field('username','账号','username',{value:draft.username,placeholder:register ? '3–24 位，以字母开头' : ''})}
    ${register ? field('password','密码','new-password',{password:true,placeholder:'10–128 个字符'}) : field('password','密码','current-password',{password:true})}
  </div>`;
}

function auth(register = false) {
  keepDraft();
  setHeader(register ? '邀请码注册' : '登录');
  const reason = {
    replaced: '你的账号已在其他设备登录。', expired: '登录已过期，请重新登录。',
    removed: '你已被移出房间。'
  }[entry.reason];
  panel(`<div class="tabs" role="group" aria-label="账号">
      <button data-action="login" aria-pressed="${!register}">登录</button>
      <button data-action="register" aria-pressed="${register}">邀请码注册</button>
    </div>
    ${reason ? `<p role="status">${html(reason)}</p>` : ''}
    <form data-action="${register ? 'register' : 'login'}" method="post">
      ${credentials(register)}
      ${submit(register ? '注册并登录' : '登录')}
    </form>`,
    register ? 'register' : 'login');
}

function roomHeading() {
  const buyin = room.buyin != null ? `<p>买入 ${Number(room.buyin).toLocaleString('zh-CN')}</p>` : '';
  return `<div class="room"><h1>房间 ${html(room.room)}</h1>${buyin}</div>`;
}
function invite(guest = !user || user.guest) {
  keepDraft();
  setHeader('房间邀请');
  const current = user && guest === user.guest &&
    (!guest || (user.game === room.game && user.room === room.room));
  const tabs = `<div class="tabs" role="group" aria-label="加入方式">
    <button data-action="guest" aria-pressed="${guest}">游客加入</button>
    <button data-action="login" aria-pressed="${!guest}">${user && !user.guest?'我的账号':'账号登录'}</button>
  </div>`;
  const contents = current ? `<div class="identity">
      <div class="fields"><div class="bar">
        <strong>${html(user.name)}</strong><button data-action="logout">退出登录</button>
      </div></div>${message}
      <button class="primary" data-action="enter">${room.seated?'返回房间':'进入房间'}</button>
    </div>` : `<form data-action="${guest?'guest':'login'}" method="post">
      ${guest ? '<div class="fields">'+nickname(draft.name ?? room.name)+'</div>' : credentials()}
      ${submit(guest ? '加入房间' : '登录并加入')}
    </form>`;
  panel(roomHeading() + (room.seated ? '' : tabs) + contents, 'invitation');
}

function unavailable() {
  room = null;
  setHeader('房间邀请');
  panel(`<h1>暂时无法加入</h1><p>房间已满、已开局或已关闭。</p>
    ${user ? '<button class="primary" data-action="retry">重试</button>' :
      `<form data-action="login" method="post">${credentials()}${submit('登录并返回房间')}</form>`}
    <a class="center" href="${html(home)}">返回大厅</a>`);
}

async function inspectInvitation(proceed = false) {
  if (!entry.ticket) return invalidInvite();
  try {
    room = await request('inspect', {ticket:entry.ticket});
  } catch (error) {
    if (revision === null) return;
    if (error.result?.code === 'room_unavailable') return unavailable();
    return invalidInvite(!error.status || error.status >= 500 || error.status === 429);
  }
  if (room.game !== game || !room.room) return invalidInvite();
  const remaining = room.expires * 1000 - Date.now();
  if (remaining <= 0) return invalidInvite();
  if (proceed) return enter(room);
  clearTimeout(expiry);
  expiry = setTimeout(() => invalidInvite(), Math.min(remaining, 2147483647));
  invite();
}

function invalidInvite(retry = false) {
  modal.close();
  if (!retry) {
    clearEntry();
    room = null;
  }
  setHeader('房间邀请');
  panel(`<h1>${retry ? '暂时无法打开邀请链接' : '邀请已失效'}</h1>
    <p>${retry ? '请检查网络连接后重试。' : '请让房主重新发送邀请链接。'}</p>
    ${retry ? '<button class="primary" data-action="retry">重试</button>' : ''}
    <a class="center" href="${html(home)}">返回大厅</a>`);
}

function enter(target) {
  clearEntry();
  const query = new URLSearchParams({ join: target.room });
  if (target.buyin != null) query.set('buyin', target.buyin);
  const base = game === target.game ? '/' : gameURL(catalog.get(target.game));
  if (!base) return invalidInvite();
  if (base === '/' && location.pathname === '/') {
    history.replaceState(null, '', '/#' + query);
    return location.reload();
  }
  location.replace(base + '#' + query);
}

function gameReturn() {
  if(!game) return null;
  const from=new URLSearchParams(location.search).get('from');
  if(!from || !/^\/[a-zA-Z0-9_/-]*$/.test(from) || from.startsWith('//') ||
      ['/account','/history','/admin','/invite'].includes(from) || from.startsWith('/_hub/'))return '/';
  return from;
}

function account(saved='') {
  setHeader(user.guest ? '房间信息' : '账号设置','account');
  if (user.guest) {
    panel(`<h1>${html(user.name)}</h1><p>${html(catalog.get(user.game)?.name)} · 房间 ${html(user.room)}</p>
      ${message}<button class="primary" data-action="return">返回房间</button>
      <button class="center danger" data-action="logout">退出登录</button>`);
    return;
  }
  const initial = Array.from(user.name)[0].toUpperCase();
  const back = gameReturn();
  main.innerHTML = `<div class="account-heading"><h1>账号设置</h1>${notice}
    <a class="link" id="return-link" href="${html(back || home)}">${symbol('previous')}${back?'返回游戏':'返回大厅'}</a></div>
    <div class="preferences">
      <div class="personal">
        <span class="avatar" aria-hidden="true">${html(initial)}</span>
        <div class="identity"><h2>${html(user.name)}</h2><p>@${html(user.username)}</p></div>
        <button data-action="edit-name" aria-haspopup="dialog">修改昵称</button>
      </div>
      <button class="account-row" data-action="password" aria-haspopup="dialog">${icon('M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2ZM8 10V7a4 4 0 0 1 8 0v3m-4 4v3')}<span>修改密码</span>${symbol('next')}</button>
      <button class="account-row danger" data-action="logout">${icon('M10 4H5Q3 4 3 6v12q0 2 2 2h5m-1-8h12m-5-5 5 5-5 5')}<span>退出登录</span></button>
    </div>
    ${message}`;
  if (saved) {
    const status=main.querySelector('.notice');
    status.textContent=saved;
    setTimeout(()=>{status.textContent='';},4500);
  }
  if(entry.action==='password') {
    entry.action=null;
    password();
  }
}

function editName() {
  dialog('修改昵称',`<form method="post" data-action="profile">
    <input id="field-name" required name="name" autocomplete="nickname" aria-label="昵称"
      spellcheck="false" value="${html(user.name)}" placeholder="1–10 个字符">
    ${submit('保存昵称')}
  </form>`);
  const input=modal.querySelector('#field-name');
  const save=modal.querySelector('[type=submit]');
  const update=()=>{
    const value=input.value.normalize('NFKC').trim();
    save.disabled = !value || value===user.name;
  };
  input.addEventListener('input',update);
  update();
  input.focus();
  input.select();
}

function password() {
  dialog('修改密码', `<form method="post" data-action="password">
    <input type="hidden" name="username" autocomplete="username" value="${html(user.username)}">
    ${user.legacy ? '<p>可用原掼蛋密码或德州密钥验证。修改后，两者都将失效。</p>' : ''}
    ${field('current','当前密码','current-password',{password:true})}
    ${newPassword()}
    ${field('confirm','确认新密码','new-password',{password:true})}
    ${submit('保存密码')}
  </form>`);
  modal.querySelector('#field-current').focus();
}

function signOut() {
  return run(main, async () => {
    const guest = user?.guest;
    await request('logout', {});
    setSession({user:null});
    if(room && entry.ticket) return start();
    if(entry.code){
      entry.reason=null;
      return auth(true);
    }
    const target=guest && game ? '/' : home;
    location.replace(target+'?reason=logout');
  });
}

function registerInvitation() {
  setHeader('邀请码注册');
  panel(`<h1>邀请码注册</h1>
    <p>你已登录「${html(user.name)}」。请先退出登录，再注册新账号。</p>${message}
    <button class="primary" data-action="logout">退出并注册</button>
    <button class="center" data-action="keep">继续使用当前账号</button>`);
}

function renderCodes(codes) {
  const list = modal.querySelector('#codes');
  if (!list) return;
  list.innerHTML = codes.length ? codes.map(item => {
    const expiration = new Date(item.expires * 1000).toLocaleString('zh-CN', {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
    });
    return `<div class="item" data-id="${html(item.id)}">
      <div class="details"><code>${html(item.code)}</code><p>${expiration} 到期</p></div>
      <div class="links"><button data-action="copy-code">复制邀请码</button><button data-action="copy">复制链接</button><button class="danger" data-action="revoke">撤销</button></div>
      <div class="links" hidden><button data-action="cancel-revoke">取消</button><button class="danger" data-action="confirm-revoke">确认撤销</button></div>
    </div>`;
  }).join('') : '<p>暂无可用邀请码</p>';
}
async function invitations() {
  dialog('注册邀请码', `<button class="primary" data-action="create" disabled>生成邀请码</button>
    ${message}${notice}<div id="codes"><p>正在加载…</p></div>`);
  const button = modal.querySelector('[data-action=create]');
  try {
    const {codes} = await request('codes');
    if (!button.isConnected || !modal.open) return;
    renderCodes(codes);
    button.disabled = false;
  } catch (error) {
    if (!button.isConnected || !modal.open) return;
    modal.querySelector('#codes').innerHTML = '<button data-action="codes">重新加载</button>';
    showError(modal, error);
  }
}

async function copyLink(row, codeOnly = false) {
  const code = row.querySelector('code').textContent;
  const link = codeOnly ? code : home + '#register=' + encodeURIComponent(code);
  const label = codeOnly ? '邀请码' : '注册链接';
  const status = modal.querySelector('[role=status]');
  modal.querySelector('.copy-field')?.remove();
  try {
    await navigator.clipboard.writeText(link);
    status.textContent = label + '已复制';
  } catch {
    if (!row.isConnected) return;
    const input = document.createElement('input');
    input.className = 'copy-field';
    input.setAttribute('aria-label', label);
    input.readOnly = true;
    input.value = link;
    row.append(input);
    input.select();
    status.textContent = '请手动复制' + label + '。';
  }
}

function showError(root, error) {
  if (!root.isConnected) return;
  if (user && error.status === 401) checkSession();
  const fieldName = ({username_invalid:'username',username_reserved:'username',username_taken:'username',
    invalid_code:'code',invalid_name:'name',name_reserved:'name',invalid_password:'password',
    current_password_incorrect:'current',password_reused:'password'})[error.result?.code];
  const input = fieldName && root.querySelector('input[name="'+fieldName+'"]');
  if(input) {
    input.setAttribute('aria-invalid','true');
    input.focus();
  }
  const alert = root.querySelector('[role=alert]');
  if (alert) alert.textContent = error.result?.error || '暂时无法连接服务器，请稍后再试。';
}

function validate(form, values) {
  const check = (name, valid, text) => {
    if (valid) return;
    const input = form.elements.namedItem(name);
    input.setAttribute('aria-invalid', 'true');
    input.focus();
    throw { result: { error: text } };
  };
  const action = form.dataset.action;
  if ('code' in values) {
    values.code=values.code.normalize('NFKC').replace(/[\s-]+/g,'').toUpperCase();
    check('code', /^[A-Z0-9]{16}$/.test(values.code), '请输入 16 位邀请码。');
  }
  if ('name' in values) values.name=values.name.normalize('NFKC').trim();
  if ('name' in values) check('name', values.name && [...values.name].length <= 10, '昵称长度应为 1–10 个字符。');
  if (action === 'login') check('username', values.username, '请输入账号。');
  if (action === 'register') check('username', /^[a-zA-Z][a-zA-Z0-9_]{2,23}$/.test(values.username),
    '账号为 3–24 位，须以英文字母开头，只能包含英文字母、数字和下划线。');
  if (action === 'register' || action === 'password') {
    const length = [...values.password].length;
    check('password', values.password.trim() && length >= 10 && length <= 128, '密码长度应为 10–128 个字符，不能全是空格。');
  }
  if (action === 'password') {
    check('password', values.password!==values.current,'新密码不能与当前密码相同。');
    check('confirm', values.password===values.confirm,'两次输入的密码不一致。');
    delete values.confirm;
  }
}

function confirmLogin(switching = false) {
  dialog(switching ? '切换身份？' : '在这台设备上登录？', `<p>${switching ?
    '切换后，「'+html(user.name)+'」会在此浏览器的所有标签页中退出登录。' :
    '此账号已在其他设备登录。继续后，原设备会自动退出登录。'}</p>
    <div class="takeover">
      <button data-action="close">取消</button>
      <button class="primary" data-action="replace">${switching?'确认切换':'继续登录'}</button>
    </div>`);
  return new Promise(resolve => {
    modal.returnValue = '';
    modal.addEventListener('close', () => resolve(modal.returnValue === 'replace'), {once:true});
    modal.querySelector('.takeover button').focus();
  });
}

async function submitForm(form) {
  const action = form.dataset.action;
  const values = Object.fromEntries(new FormData(form));
  for (const key of ['username', 'name', 'code']) if (key in values) values[key] = values[key].trim();
  validate(form, values);
  if (entry.invite && user && ['guest','login'].includes(action)) {
    if (!await confirmLogin(true) || !form.isConnected) return;
    if (action === 'guest') values.switch_session = true;
  }
  if (action === 'guest') values.ticket = entry.ticket;
  let result;
  try {
    result = await request(action, values);
  } catch (error) {
    if (action === 'login' && error.status === 409 && error.result?.code === 'session_active') {
      if (!await confirmLogin() || !form.isConnected) return;
      result = await request('login', { ...values, replace: true });
    } else {
      if (action === 'guest' && error.result?.code === 'name_taken' && error.result.name) {
        const input = form.elements.namedItem('name');
        input.value = error.result.name;
        input.select();
      }
      if (action === 'guest' && error.result?.code === 'room_unavailable') return unavailable();
      if (action === 'guest' && (error.status === 410 || error.status === 404)) return invalidInvite();
      throw error;
    }
  }
  if (!form.isConnected) return location.reload();
  if (action === 'profile') {
    user = result.user;
    modal.close();
    account('昵称已修改');
    main.querySelector('[data-action=edit-name]').focus({preventScroll:true});
    return;
  }
  setSession(result);
  if (action === 'password') {
    modal.close();
    account('密码已修改');
    main.querySelector('[data-action=password]').focus({preventScroll:true});
    return;
  }
  form.reset();
  if (entry.invite) return action === 'guest' ? enter(room) : inspectInvitation(true);
  clearEntry();
  renderPage();
}

async function run(root, task) {
  if (root.getAttribute('aria-busy') === 'true') return;
  root.setAttribute('aria-busy', 'true');
  const buttons = Array.from(root.querySelectorAll('button:enabled'));
  buttons.forEach(button => { button.disabled = true; });
  for (const target of root.querySelectorAll('[role="alert"], [role="status"]')) target.textContent = '';
  try {
    await task();
  } catch (error) {
    showError(root, error);
  } finally {
    buttons.forEach(button => { button.disabled = false; });
    root.removeAttribute('aria-busy');
  }
}

document.addEventListener('submit', event => {
  if (!event.target.dataset.action) return;
  event.preventDefault();
  const form = event.target;
  run(form.closest('dialog, #content'), () => submitForm(form));
});
document.addEventListener('input', event => event.target.removeAttribute('aria-invalid'));
document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || button.disabled || topbar.contains(button)) return;
  if (button.classList.contains('show')) {
    const input = button.previousElementSibling;
    const visible = input.type === 'password';
    input.type = visible ? 'text' : 'password';
    button.setAttribute('aria-pressed', visible);
    button.setAttribute('aria-label', (visible ? '隐藏' : '显示') + input.labels[0].textContent);
    button.innerHTML = icon('M2 12Q12 -3 22 12Q12 27 2 12ZM15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0' + (visible ? 'M3 3l18 18' : ''));
    return;
  }
  const row = button.closest('.item');
  switch (button.dataset.action) {
    case 'guest':
    case 'login':
    case 'register':
      if (button.getAttribute('aria-pressed') === 'true') break;
      if (room) invite(button.dataset.action === 'guest');
      else auth(button.dataset.action === 'register');
      main.querySelector('.tabs [aria-pressed=true]')?.focus({preventScroll:true});
      break;
    case 'enter':
    case 'return': run(main, async () => {
      if (!await verifySession() || !button.isConnected) return;
      if (button.dataset.action === 'enter') return inspectInvitation(true);
      enter(user);
    }); break;
    case 'keep': clearEntry(); renderPage(); break;
    case 'edit-name': editName(); break;
    case 'password': password(); break;
    case 'close': modal.close(); break;
    case 'replace': modal.close('replace'); break;
    case 'codes': invitations(); break;
    case 'create': run(modal, async () => {
      const result = await request('codes', {});
      const list = modal.querySelector('#codes');
      if (!list) return;
      const previous = Array.from(list.querySelectorAll('.item'));
      renderCodes([result]);
      list.append(...previous);
    }); break;
    case 'copy': copyLink(row); break;
    case 'copy-code': copyLink(row, true); break;
    case 'revoke':
    case 'cancel-revoke': {
      const [actions,confirm] = row.querySelectorAll('.links');
      actions.hidden = button.dataset.action === 'revoke';
      confirm.hidden = !actions.hidden;
      (actions.hidden ? confirm.firstElementChild : actions.lastElementChild).focus();
      break;
    }
    case 'confirm-revoke':
      run(modal, async () => {
        await request('revoke', {id: row.dataset.id});
        row.remove();
        if (!modal.querySelector('.item')) renderCodes([]);
      });
      break;
    case 'retry': start(); break;
    case 'reload': location.reload(); break;
    case 'logout': signOut(); break;
  }
});

async function start() {
  try {
    const state = await request('me');
    game = state.game;
    home = new URL('/',state.home).href;
    catalog.clear();
    state.games.forEach(item=>catalog.set(item.id,item));
    setSession(state);
    if (!entry.reason) entry.reason = state.reason;
    if (entry.invite) return await inspectInvitation();
    if (!user) return auth(Boolean(entry.code));
    if(entry.code) return registerInvitation();
    clearEntry();
    renderPage();
    if(entry.action==='codes' && user.owner) {
      entry.action=null;
      invitations();
    }
  } catch {
    setHeader('连接失败');
    panel('<h1>暂时无法连接服务器</h1><button class="primary" data-action="retry">重新连接</button>');
  }
}

async function verifySession() {
  const previous = revision;
  const state = await request('me');
  if (revision !== previous) return false;
  if (!state.user && user) {
    setSession(state);
    modal.close();
    entry.reason = state.reason && state.reason !== 'login' ? state.reason : 'expired';
    if (entry.invite && entry.ticket) await inspectInvitation();
    else auth();
    return false;
  }
  if (state.user && (!user || state.revision !== previous || state.user.id !== user.id)) {
    sessionChanged();
    return false;
  }
  if (user && state.user && user.name!==state.user.name) {
    setSession(state);
    if(document.documentElement.dataset.page==='account' && !user.guest) {
      main.querySelector('.personal h2').textContent=user.name;
      main.querySelector('.avatar').textContent=Array.from(user.name)[0].toUpperCase();
      main.querySelector('.notice').textContent='';
      setHeader('账号设置','account');
      modal.querySelector('#field-name')?.dispatchEvent(new Event('input'));
    } else if (document.documentElement.dataset.page!=='auth') {
      setHeader(document.title.split(' · ')[0],document.documentElement.dataset.page);
    }
  }
  return true;
}

let checking = false;
async function checkSession() {
  if (!revision || document.hidden || checking || document.querySelector('[aria-busy=true]')) return;
  checking = true;
  try {
    if (await verifySession() && !modal.open && ['lobby','rooms'].includes(document.documentElement.dataset.page)) {
      await refreshLobby?.();
    }
  } catch {
    // Do not interrupt an active session on a temporary network error.
  } finally {
    checking = false;
  }
}
document.addEventListener('visibilitychange', checkSession);
window.addEventListener('pageshow', event => { if (event.persisted) checkSession(); });
setInterval(checkSession, 12000);
start();
