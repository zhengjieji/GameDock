// Common navigation for the platform and game adapters. Navigation items keep
// their original nodes, so game actions and assistive labels stay attached.
(() => {
  'use strict';
  const logo = `<svg aria-hidden="true" viewBox="0 0 64 64" width="32" height="32">
    <defs><linearGradient id="gd-mark" x1="0" x2=".35" y1="0" y2="1">
      <stop stop-color="#5198ff"/><stop offset="1" stop-color="#1749d0"/>
    </linearGradient></defs>
    <rect x="1" y="1" width="62" height="62" rx="16" fill="url(#gd-mark)"/>
    <path d="M21 43q11 4 22 0" stroke="#aad7ff" stroke-width="5.5" stroke-linecap="round" fill="none"/>
    <path d="M12 27q2-10 11-10h18q9 0 11 10l3 13c1.5 7-5 10-10 5l-6-7H25l-6 7c-5 5-11.5 2-10-5Z" fill="#fff"/>
    <path d="M18 28h10m-5-5v10" stroke="#185ed9" stroke-width="3.8" stroke-linecap="round"/>
    <g fill="#185ed9"><circle cx="39" cy="30" r="2.8"/><circle cx="45" cy="24" r="2.8"/></g>
  </svg><span>GameDock</span>`;
  const icons = {
    account:'M4 20c0-8 16-8 16 0M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
    password:'M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2ZM8 10V7a4 4 0 0 1 8 0v3m-4 4v3',
    logout:'M10 4H5Q3 4 3 6v12q0 2 2 2h5m-1-8h12m-5-5 5 5-5 5',
    codes:'M3 20c0-7 13-7 13 0M13 8a3.7 3.7 0 1 1-7.4 0A3.7 3.7 0 1 1 13 8M19 8v6m-3-3h6',
    home:'M3 10 12 3l9 7v10h-6v-7H9v7H3Z',
    rooms:'M3 20h18M6 20V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v15M14 12h.5',
    history:'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5m4 0v5l3 2',
    admin:'M4 7h6m4 0h6M4 17h10m4 0h2M12 4v6m4 4v6',
    update:'M20 11a8 8 0 1 0-2 7M20 5v6h-6',
    down:'m6 9 6 6 6-6'
  };
  const icon = key => `<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[key]}"/></svg>`;
  let controller;
  function mount({host, user, home, nav=[], tools=[], title='', navigate, game=false}) {
    controller?.abort();
    controller = new AbortController();
    const {signal} = controller;
    host.classList.add('dock-header');
    host.dataset.wide = String(game && nav.length > 3);
    host.innerHTML = `<div class="dock-frame">
      <div class="dock-brand"><a id="hub-home" aria-label="GameDock 游戏大厅"></a><span class="dock-section"></span></div>
      <div class="dock-tabs"><button type="button" class="dock-switch" aria-expanded="false" aria-controls="navigation"></button><nav id="navigation" aria-label="主导航"></nav></div>
      <div class="dock-actions"></div>
    </div>`;
    const find = selector => host.querySelector(selector);
    const brand = find('#hub-home');
    brand.innerHTML = logo;
    brand.href = home;
    brand.title = user?.guest ? '房间信息' : '返回大厅';
    const tabs = find('#navigation');
    tabs.append(...nav);
    const actions = find('.dock-actions');
    actions.append(...tools);
    const section = find('.dock-section');
    section.textContent = title;
    if (!user) return;
    function follow(event, key) {
      if (event.currentTarget.tagName==='A' &&
          (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) return;
      event.preventDefault();
      dismiss();
      navigate(key);
    }
    brand.addEventListener('click',event=>follow(event,user.guest?'account':'home'));
    if (user.guest) {
      brand.href = '/account';
      brand.setAttribute('aria-label','房间信息');
    }
    const make = (key,label) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.destination = key;
      button.innerHTML = icon(key)+'<span></span>';
      button.lastChild.textContent = label;
      button.addEventListener('click',event=>follow(event,key));
      return button;
    };
    if (user.owner && !user.guest) {
      const invite = make('codes','邀请码');
      invite.setAttribute('aria-label','注册邀请码');
      invite.dataset.action = 'codes';
      actions.append(invite);
    }
    const group = document.createElement('div');
    group.className = 'dock-profile';
    group.innerHTML = `<button type="button" data-action="account" aria-label="账号菜单" aria-expanded="false" aria-controls="dock-menu">
      <span class="dock-avatar" aria-hidden="true"></span><span class="user-name"></span>${icon('down')}</button>
      <div id="dock-menu" hidden><div class="dock-id"><strong></strong><small></small></div></div>`;
    actions.append(group);
    const toggle = group.firstElementChild, menu = group.lastElementChild;
    const name = user.name || user.username;
    toggle.title = name + (user.guest ? ' · 房间信息' : ' · 账号设置');
    find('.user-name').textContent = name;
    find('.dock-avatar').textContent = Array.from(name)[0].toUpperCase();
    menu.querySelector('strong').textContent = name;
    menu.querySelector('small').textContent = user.guest ? '游客' : '@'+user.username;
    menu.append(make('account',user.guest?'房间信息':'账号设置'));
    if (user.guest) menu.append(make('history','我的战绩'));
    if (!user.guest) {
      menu.append(make('password','修改密码'));
      if (game) {
        menu.append(make('home','游戏大厅'), make('rooms','房间'), make('history','我的战绩'));
        if(user.owner)menu.append(make('admin','管理'));
      }
    }
    if(game){
      const update=make('update','更新游戏');
      update.hidden=true;
      menu.append(update);
    }
    menu.append(make('logout','退出登录'));
    const switcher = find('.dock-switch');
    switcher.innerHTML='<span></span>'+icon('down');
    const syncTab = () => {
      const current=tabs.querySelector('[aria-current=page],.active') || tabs.firstElementChild;
      switcher.firstChild.textContent=current?.textContent.trim() || title;
    };
    syncTab();
    if (nav.length>3) {
      const observer=new MutationObserver(syncTab);
      observer.observe(tabs,{childList:true,subtree:true,attributeFilter:['aria-current','class']});
      signal.addEventListener('abort',()=>observer.disconnect());
    }
    function dismiss(focus=false) {
      if (focus) (!menu.hidden ? toggle : switcher).focus();
      menu.hidden = true;
      toggle.setAttribute('aria-expanded','false');
      switcher.setAttribute('aria-expanded','false');
    }
    for(const button of [toggle,switcher]) {
      button.addEventListener('click',()=>{
        const open = button.getAttribute('aria-expanded')!=='true';
        dismiss();
        if(open) {
          button.setAttribute('aria-expanded','true');
          if(button===toggle)menu.hidden=false;
        }
      });
    }
    tabs.addEventListener('click',()=>dismiss(),{signal});
    document.addEventListener('pointerdown',event=>{
      if (!group.contains(event.target) && !tabs.parentElement.contains(event.target)) dismiss();
    },{signal});
    document.addEventListener('focusin',event=>{
      if (!group.contains(event.target) && !tabs.parentElement.contains(event.target)) dismiss();
    },{signal});
    document.addEventListener('keydown',event=>{
      if(event.key==='Escape' && (!menu.hidden||switcher.getAttribute('aria-expanded')==='true')){
        event.preventDefault();
        event.stopPropagation();
        dismiss(true);
      }
    },{signal,capture:true});
  }
  window.DockHeader = Object.freeze({mount,logo});
})();
