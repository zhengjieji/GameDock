'use strict';

const main = document.querySelector('#content');
const actions = document.querySelector('#actions');
const modal = document.querySelector('dialog');
const games = document.querySelector('#games').content;
const titles = { gd: '掼蛋', poker: '德州扑克' };
const roots = { gd: games.querySelector('.gd').href, poker: games.querySelector('.poker').href };

function readEntry() {
  const params = new URLSearchParams(location.hash.slice(1));
  const state = location.hash ? null : history.state;
  const entry = {
    invite: location.pathname === '/invite' || params.has('invite') || Boolean(state?.ticket),
    ticket: params.get('invite') ?? state?.ticket,
    code: params.get('register') ?? state?.code,
    reason: new URLSearchParams(location.search).get('reason')
  };
  // Keep reloads working without leaving the secret in the address bar.
  if (location.hash || entry.reason) {
    history.replaceState({ticket: entry.ticket, code: entry.code}, '', location.pathname);
  }
  return entry;
}
const entry = readEntry();
let user, game, room, expiry;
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
  setHeader('登录状态已变化');
  panel('<h1>登录状态已变化</h1><button class="primary" data-action="reload">重新载入</button>');
}

function clearEntry() {
  history.replaceState(null, '', location.pathname);
  entry.ticket = entry.code = null;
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

function html(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}
function icon(path) {
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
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
const message = '<p role="alert" class="error"></p>';
const notice = '<p role="status" class="notice"></p>';
const submit = label => `${message}<button type="submit" class="primary">${label}</button>`;

function setHeader(title, signedIn = false) {
  document.title = title + ' · Superuoji';
  main.removeAttribute('aria-busy');
  actions.textContent = titles[game] || '游戏大厅';
  if (signedIn) {
    actions.innerHTML = `${user.owner && !user.guest ? '<button data-action="codes">邀请码</button>' : ''}
      <button class="user" data-action="account" aria-label="账号设置">
        ${icon('M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM15.5 9.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0ZM5.5 18.5a7.8 7.8 0 0 1 13 0')}
        <span>${html(user.name)}</span>
      </button>`;
  }
}

function panel(content, mode = '') {
  const illustration = titles[game] ? games.querySelector(`.${game} .art`) : document.querySelector('#cover').content;
  main.innerHTML = `<div class="panel ${mode}"><div class="cover ${game || ''}"></div>
    <section class="sheet stack">${content}</section></div>`;
  main.querySelector('.cover').append(illustration.cloneNode(true));
}

function auth(register = false) {
  setHeader(register ? '邀请码注册' : '登录');
  const reason = {
    replaced: '账号已在其他设备登录。', expired: '登录已过期，请重新登录。',
    logout: '已退出登录。', removed: '你已被移出房间。'
  }[entry.reason];
  panel(`${room ? roomHeading() : `<div class="tabs" role="group" aria-label="账号">
      <button data-action="login" aria-pressed="${!register}">登录</button>
      <button data-action="register" aria-pressed="${register}">邀请码注册</button>
    </div>`}
    ${reason && !register ? `<p role="status">${html(reason)}</p>` : ''}
    <form data-action="${register ? 'register' : 'login'}" method="post">
      <div class="fields">
        ${register ? field('code','邀请码','off',{value:entry.code}) + nickname() : ''}
        ${field('username','账号','username',{placeholder:register ? '3–24 位，字母开头' : ''})}
        ${register ? newPassword() : field('password','密码','current-password',{password:true})}
      </div>
      ${submit(register ? '注册并登录' : room ? '登录并进入房间' : '登录')}
    </form>
    ${room ? '<button class="center under" data-action="guest">以访客身份加入</button>' : ''}`,
    register ? 'register' : 'login');
}

function roomHeading() {
  const buyin = room.game === 'poker' && room.buyin != null ? `<p>买入 ${Number(room.buyin).toLocaleString('zh-CN')}</p>` : '';
  return `<div class="room"><h1>房间 ${html(room.room)}</h1>${buyin}</div>`;
}
function invite() {
  setHeader('房间邀请');
  if (!user) {
    panel(`${roomHeading()}
      <form data-action="guest" method="post">${nickname(room.name)}${submit('以访客身份加入')}</form>
      <button class="center under" data-action="login">登录已有账号</button>`);
    return;
  }
  if (user.guest && (user.game !== room.game || user.room !== room.room)) {
    panel(`${roomHeading()}<p>你已在另一间房，切换房间需要退出当前访客身份。</p>
      ${message}<button class="primary" data-action="logout">退出并切换房间</button>`);
    return;
  }
  panel(`${roomHeading()}<p>当前昵称　${html(user.name)}</p>${message}
    <button class="primary" data-action="enter">进入房间</button>
    <button class="center under" data-action="logout">切换账号</button>`);
}

function invalidInvite(retry = false) {
  if (!retry) {
    clearEntry();
    room = null;
  }
  setHeader('房间邀请');
  panel(`<h1>${retry ? '暂时无法打开邀请' : '邀请已失效'}</h1>
    <p>${retry ? '请检查网络连接后重试。' : '请让房主重新发送邀请链接。'}</p>
    ${retry ? '<button class="primary" data-action="retry">重试</button>' : ''}
    <a class="center" href="https://superuoji.com/">返回游戏大厅</a>`);
}

function enter(target) {
  clearEntry();
  const query = new URLSearchParams({ join: target.room });
  if (target.game === 'poker' && target.buyin != null) query.set('buyin', target.buyin);
  const base = game === target.game ? '/' : roots[target.game];
  if (base === '/' && location.pathname === '/') {
    history.replaceState(null, '', '/#' + query);
    return location.reload();
  }
  location.replace(base + '#' + query);
}

function lobby() {
  setHeader('游戏大厅', true);
  main.replaceChildren(games.cloneNode(true));
}

function account(saved = false) {
  setHeader('账号设置');
  if (user.guest) {
    panel(`<h1>${html(user.name)}</h1><p>${titles[user.game]} · 房间 ${html(user.room)}</p>
      ${message}<button class="primary" data-action="return">返回房间</button>
      <button class="center danger" data-action="logout">退出登录</button>`);
    return;
  }
  actions.innerHTML = `<a href="/">${game ? '返回游戏' : '返回大厅'}</a>`;
  panel(`<div class="room"><h1>账号设置</h1><p>${html(user.username)}</p></div>
    <form method="post" data-action="profile">
      ${nickname(user.name)}
      <p class="notice" role="status">${saved ? '昵称已保存' : ''}</p>
      ${submit('保存昵称')}
    </form>
    <div class="links">
      <button data-action="password">${user.legacy ? '设置密码' : '修改密码'}</button>
      ${user.owner ? '<button data-action="codes">邀请码</button>' : ''}
      <button class="danger" data-action="logout">退出登录</button>
    </div>`, 'settings');
}

function dialog(title, content) {
  const saved = main.querySelector('[role=status]');
  if (saved) saved.textContent = '';
  modal.innerHTML = `<div class="stack">
    <div class="bar dialog-title"><h2 id="dialog-title">${title}</h2>
      <button class="close" aria-label="关闭" data-action="close">${icon('M6 6l12 12M18 6 6 18')}</button>
    </div>
    ${content}
  </div>`;
  modal.showModal();
}
modal.addEventListener('close', () => { if (!modal.open) modal.replaceChildren(); });
modal.addEventListener('cancel', event => {
  if (modal.getAttribute('aria-busy') === 'true') event.preventDefault();
});

function password() {
  dialog(user.legacy ? '设置密码' : '修改密码', `<form method="post" data-action="password">
    <input type="hidden" name="username" autocomplete="username" value="${html(user.username)}">
    ${user.legacy ? '<p>当前密码可使用掼蛋密码或 PokerLab Key。</p>' : ''}
    ${field('current','当前密码','current-password',{password:true})}
    ${newPassword()}${submit('保存密码')}
  </form>`);
  modal.querySelector('#field-current').focus();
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
      <div class="links"><button data-action="copy">复制链接</button><button class="danger" data-action="revoke">撤销</button></div>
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

async function copyLink(row) {
  const link = 'https://superuoji.com/#register=' + encodeURIComponent(row.querySelector('code').textContent);
  const status = modal.querySelector('[role=status]');
  modal.querySelector('.copy-field')?.remove();
  try {
    await navigator.clipboard.writeText(link);
    status.textContent = '注册链接已复制';
  } catch {
    if (!row.isConnected) return;
    const input = document.createElement('input');
    input.className = 'copy-field';
    input.setAttribute('aria-label', '注册链接');
    input.readOnly = true;
    input.value = link;
    row.append(input);
    input.select();
    status.textContent = '请选择并复制注册链接。';
  }
}

function showError(root, error) {
  if (!root.isConnected) return;
  if (user && error.status === 401) checkSession();
  const alert = root.querySelector('[role=alert]');
  if (alert) alert.textContent = error.result?.error || '暂时无法连接，请稍后重试。';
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
  if ('code' in values) check('code', values.code, '请输入邀请码。');
  if ('name' in values) check('name', values.name && [...values.name].length <= 10, '昵称需为 1–10 个字符。');
  if (action === 'login') check('username', values.username, '请输入账号。');
  if (action === 'register') check('username', /^[a-zA-Z][a-zA-Z0-9_]{2,23}$/.test(values.username),
    '账号需为 3–24 位，以字母开头，只能使用字母、数字和下划线。');
  if (action === 'register' || action === 'password') {
    const length = [...values.password].length;
    check('password', length >= 10 && length <= 128, '密码需为 10–128 个字符。');
  }
}

async function submitForm(form) {
  const action = form.dataset.action;
  const values = Object.fromEntries(new FormData(form));
  for (const key of ['username', 'name', 'code']) if (key in values) values[key] = values[key].trim();
  validate(form, values);
  if (action === 'guest') values.ticket = entry.ticket;
  let result;
  try {
    result = await request(action, values);
  } catch (error) {
    if (action === 'login' && error.status === 409 && error.result?.code === 'session_active') {
      if (!confirm('在此设备登录并使其他设备下线？')) return;
      result = await request('login', { ...values, replace: true });
    } else {
      if (action === 'guest' && error.result?.code === 'name_taken' && error.result.name) {
        const input = form.elements.namedItem('name');
        input.value = error.result.name;
        input.select();
      }
      if (action === 'guest' && (error.status === 410 || error.status === 404)) return invalidInvite();
      throw error;
    }
  }
  if (!form.isConnected) return location.reload();
  if (action === 'profile') {
    user = result.user;
    return account(true);
  }
  setSession(result);
  if (action === 'password') {
    modal.close();
    account();
    main.querySelector('[role=status]').textContent = '密码已保存';
    return;
  }
  form.reset();
  if (room) return enter(room);
  clearEntry();
  if (game) return location.replace('/');
  lobby();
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
  event.preventDefault();
  const form = event.target;
  run(form.closest('dialog, #content'), () => submitForm(form));
});
document.addEventListener('input', event => event.target.removeAttribute('aria-invalid'));
document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || button.disabled) return;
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
    case 'login':
    case 'register':
      if (button.getAttribute('aria-pressed') !== 'true') auth(button.dataset.action === 'register');
      break;
    case 'guest': invite(); break;
    case 'enter':
    case 'return': run(main, async () => {
      const target = button.dataset.action === 'enter' ? room : user;
      if (await verifySession() && button.isConnected) enter(target);
    }); break;
    case 'account': location.assign('/account'); break;
    case 'password': password(); break;
    case 'close': modal.close(); break;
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
    case 'revoke':
      if (!confirm('撤销后，此邀请码和注册链接将失效。确认撤销？')) break;
      run(modal, async () => {
        await request('revoke', {id: row.dataset.id});
        row.remove();
        if (!modal.querySelector('.item')) renderCodes([]);
      });
      break;
    case 'retry': start(); break;
    case 'reload': location.reload(); break;
    case 'logout': run(main, async () => {
      await request('logout', {});
      setSession({user:null});
      if (room) return start();
      location.replace('/?reason=logout');
    }); break;
  }
});

async function start() {
  try {
    const state = await request('me');
    game = state.game;
    setSession(state);
    if (!entry.reason) entry.reason = state.reason;
    if (entry.invite) {
      if (!entry.ticket) return invalidInvite();
      try {
        room = await request('inspect', {ticket: entry.ticket});
      } catch (error) {
        if (revision === null) return;
        return invalidInvite(!error.status || error.status >= 500 || error.status === 429);
      }
      if (room.game !== game || !room.room) return invalidInvite();
      const remaining = room.expires * 1000 - Date.now();
      if (remaining <= 0) return invalidInvite();
      clearTimeout(expiry);
      expiry = setTimeout(() => invalidInvite(), Math.min(remaining, 2147483647));
      return invite();
    }
    if (!user) return auth(Boolean(entry.code));
    clearEntry();
    if (location.pathname === '/account' || user.guest) return account();
    if (game) return location.replace('/');
    lobby();
  } catch {
    setHeader('连接失败');
    panel('<h1>暂时无法连接</h1><button class="primary" data-action="retry">重新连接</button>');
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
    if (room && entry.ticket) invite();
    else auth();
    return false;
  }
  if (state.user && (!user || state.revision !== previous || state.user.id !== user.id)) {
    sessionChanged();
    return false;
  }
  return true;
}

let checking = false;
async function checkSession() {
  if (!revision || document.hidden || checking || document.querySelector('[aria-busy=true]')) return;
  checking = true;
  try {
    await verifySession();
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
