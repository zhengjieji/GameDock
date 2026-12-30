import {main, modal, dialog, feedback, html, symbol, appIcon, roomInfo, message, notice, empty, number, time} from './ui.js';

const sections = {rooms:'房间',users:'玩家',limits:'设置',audit:'操作记录'};
const labels = {close:'关闭房间',revoke:'撤销邀请链接',disable:'停用账号',enable:'启用账号',logout:'强制下线',limits:'更新服务设置'};
const saved = {close:'房间已关闭',revoke:'邀请链接已撤销',disable:'账号已停用',enable:'账号已启用',logout:'玩家已下线',limits:'服务设置已保存'};
const bounds = {humans:['真人玩家上限',1,128],rooms:['房间数上限',1,64],bots:['电脑玩家上限',0,64]};
const actionButton = (action,danger=true) => `<button class="${danger ? 'danger' : ''}" data-admin-action="${action}">${labels[action]}</button>`;
const online = value => value ? '<span class="win">在线</span>' : '<span class="muted">离线</span>';
const measure = (amount,unit) => Number.isFinite(amount) ? `${number(amount)}${unit}` : '—';

function adminPage({request,catalog,user}) {
  if (!user.owner || user.guest) return;
  main.innerHTML = `<div class="page-title"><h1>管理</h1><button id="refresh" aria-label="刷新">${symbol('refresh')}刷新</button></div>
    <div class="tabs controls" role="group" aria-label="管理">
      ${Object.entries(sections).map(([key,name])=>`<button data-section="${key}">${name}</button>`).join('')}
    </div>
    <div id="service"></div>${message}${notice}<section id="admin-body"></section>`;
  const refresh = main.querySelector('#refresh');
  const service = main.querySelector('#service');
  const body = main.querySelector('#admin-body');
  const success = main.querySelector('[role=status]');
  const tabs = main.querySelectorAll('[data-section]');
  const title = id => catalog.get(id)?.name || id;
  let section = 'rooms', data, query = '';

  async function reload() {
    refresh.disabled = true;
    main.querySelector('[role=alert]').textContent = '';
    try {
      data = await request('admin');
      if (!body.isConnected) return;
      const notes = [];
      if (data.unavailable?.length) notes.push(data.unavailable.map(title).join('、')+'暂时无法连接');
      if (data.usage.pressure) {
        const reason = {cpu:'CPU 持续繁忙',memory:'可用内存不足',disk:'磁盘空间不足'}[data.usage.pressure_reason];
        notes.push((reason || '服务器繁忙')+'，已暂停新开房和新求解任务');
      }
      if (data.limits.maintenance) notes.push('维护模式已开启');
      service.innerHTML = notes.map(text=>`<p class="service-note">${html(text)}</p>`).join('');
      render();
    } catch (error) {
      if (body.isConnected) feedback(main,error);
    } finally {
      refresh.disabled = false;
    }
  }

  async function save(form,values) {
    const button = form.querySelector('button[type=submit]');
    if (button.disabled) return;
    button.disabled = true;
    const root = form.closest('dialog') || form;
    root.setAttribute('aria-busy','true');
    try {
      await request('admin',values);
      if (!body.isConnected) return;
      if (root === modal) modal.close();
      success.textContent = saved[values.action];
      await reload();
    } catch (error) {
      if (form.isConnected) feedback(form,error);
    } finally {
      button.disabled = false;
      root.removeAttribute('aria-busy');
    }
  }
  function confirmAction(action,target,subject) {
    const label = labels[action];
    dialog(label, `<form method="post" id="confirm-admin">
      <p>${html(subject)}</p>
      <div class="field"><label for="reason">操作原因</label><input name="reason" id="reason" required maxlength="160" autocomplete="off"></div>
      ${message}<button class="primary ${action === 'enable' ? '' : 'destructive'}" type="submit">确认${label}</button>
    </form>`);
    const form = modal.querySelector('form');
    form.elements.reason.focus();
    form.onsubmit = event => {
      event.preventDefault();
      const reason = form.elements.reason.value.trim();
      if (!reason) {
        form.querySelector('[role=alert]').textContent = '请输入操作原因。';
        return;
      }
      save(form,{action,...target,reason});
    };
  }
  function showRoom(room) {
    const name = [title(room.game),room.code].filter(Boolean).join(' · ');
    const roster = room.players.map(p=>`<div class="line">
      <div class="grow">${html(p.name)}${p.host ? '<span class="mine">房主</span>' : ''}</div>
      ${p.bot ? '电脑' : p.autoplay ? '托管' : online(p.online)}
    </div>`).join('');
    dialog(name,`<p>${html(roomInfo(room))}</p><div>${roster || empty('暂无玩家')}</div>
      <div class="links">${room.solo ? '' : actionButton('revoke',false)}${actionButton('close')}</div>`);
    modal.querySelectorAll('[data-admin-action]').forEach(button=>{
      const {game,id,code} = room;
      button.onclick = ()=>confirmAction(button.dataset.adminAction,{game,id,code},name);
    });
  }
  function rooms() {
    const {usage:s,limits:l} = data;
    const used = [['房间','rooms'],['真人','humans'],['电脑','bots'],['求解任务','solves']].map(([name,key])=>
      `<span>${name} <b>${number(s[key])}</b> / ${number(l[key])}</span>`).join('');
    body.innerHTML = `<div class="usage">${used}</div>` + (data.rooms.length ?
      `<div class="list">${data.rooms.map((room,index)=>`<button class="line" data-room="${index}">
        ${appIcon(catalog.get(room.game))}<span class="grow"><strong>${html([title(room.game),room.code].filter(Boolean).join(' · '))}</strong>
        <span class="meta">${html(roomInfo(room))}</span></span>${symbol('next')}</button>`).join('')}</div>` : empty('暂无房间'));
    body.querySelectorAll('[data-room]').forEach(button=>button.onclick = ()=>showRoom(data.rooms[button.dataset.room]));
  }
  function showUser(member) {
    const target = member.name || member.username;
    const controls = member.id===user.id ? '' : `<div class="links">
      ${member.online ? actionButton('logout',false) : ''}
      ${member.guest ? '' : member.disabled ? actionButton('enable',false) : actionButton('disable')}
    </div>`;
    dialog(target,`<div><p>${html(member.guest ? '游客' : member.username)}</p>
      <p>最近活动　${member.last_seen ? time(member.last_seen) : '—'}</p></div>${controls}`);
    modal.querySelectorAll('[data-admin-action]').forEach(button=>{
      button.onclick = ()=>confirmAction(button.dataset.adminAction,{uid:member.id},target);
    });
  }
  function users() {
    body.innerHTML = `<div class="tools search">
      <input type="search" placeholder="搜索账号或昵称" aria-label="搜索玩家" autocomplete="off" value="${html(query)}">
      <span class="muted">${number(data.usage.online)} 人在线</span></div><div id="members"></div>`;
    const search = body.querySelector('input');
    const list = body.querySelector('#members');
    search.oninput = () => {
      query = search.value;
      const matches = data.users.filter(u=>[u.username,u.name].some(value=>value?.toLowerCase().includes(query.trim().toLowerCase())));
      list.innerHTML = matches.length ? `<div class="list">${matches.map((member,index)=>`<button class="line" data-member="${index}">
        <span class="grow"><strong>${html(member.name)}</strong><span class="meta">${html(member.guest ? '游客' : member.username)}</span></span>
        ${member.disabled ? '<span class="danger">已停用</span>' : online(member.online)}${symbol('next')}
      </button>`).join('')}</div>` : empty('未找到玩家');
      list.querySelectorAll('[data-member]').forEach(button=>button.onclick = ()=>showUser(matches[button.dataset.member]));
    };
    search.oninput();
  }
  function limits() {
    const {usage:s,limits:l} = data;
    const fields = Object.entries(bounds).map(([key,[name,min,max]])=>`<label class="line">
      <span class="grow">${name}<span class="meta">${min}–${max}</span></span>
      <input name="${key}" type="number" inputmode="numeric" value="${html(l[key])}" required min="${min}" max="${max}">
    </label>`).join('');
    const toggles = [['maintenance','维护模式'],['pause_solves','暂停新求解任务']].map(([key,name])=>`<label class="line">
      <span class="grow">${name}</span><input type="checkbox" name="${key}" ${l[key] ? 'checked' : ''}></label>`).join('');
    body.innerHTML = `<div class="usage"><span>CPU ${measure(s.cpu,'%')}</span>
      <span>可用内存 ${measure(s.free_memory,' GiB')}</span><span>可用磁盘 ${measure(s.free_disk,' GiB')}</span></div>
      <form id="limits" method="post"><div class="list">${fields}${toggles}</div>
      ${message}<button type="submit" class="primary compact">保存设置</button></form>`;
    const form = body.querySelector('form');
    form.onsubmit = event => {
      event.preventDefault();
      const values = {action:'limits',solves:l.solves};
      for (const key of Object.keys(bounds)) values[key] = form.elements[key].valueAsNumber;
      for (const key of ['maintenance','pause_solves']) values[key] = form.elements[key].checked;
      save(form,values);
    };
  }
  function audit() {
    body.innerHTML = data.audit.length ? `<div class="list audit">${data.audit.map(log=>`<div class="line">
      <div class="grow"><strong>${html(labels[log.action] || log.action)}</strong>
      <p>${html([log.target,log.reason].filter(Boolean).join(' · '))}</p></div><time>${time(log.at)}</time>
    </div>`).join('')}</div>` : empty('暂无操作记录');
  }
  function render() {
    for (const tab of tabs) tab.setAttribute('aria-pressed',tab.dataset.section===section);
    if (data) ({rooms,users,limits,audit})[section]();
  }
  for (const tab of tabs) tab.onclick = ()=>{
    section = tab.dataset.section;
    success.textContent = '';
    render();
  };
  refresh.onclick = reload;
  render();
  reload();
}

export { adminPage };
