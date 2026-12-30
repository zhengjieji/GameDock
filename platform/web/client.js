// Loaded before each game's scripts, only on an authenticated response.
(() => {
  'use strict';
  const profile = /*SESSION*/null;
  const send = window.fetch.bind(window);
  let switching = false, busy = false;
  const home = profile && new URL('/',profile.homeUrl).href;
  let header, navigating = false;
  let ready=false, offered='', panel, deferred='', reachable=true;
  const releaseKey='hub.update.'+profile?.game;
  function drawHeader() {
    if (header) {
      window.DockHeader.mount({...header,home,user:profile,game:true,navigate});
      showUpdate();
    }
  }
  function safe(){
    return ready && offered && reachable && navigator.onLine && !switching && !navigating && !document.hidden &&
      !document.querySelector('dialog[open],[aria-modal="true"]:not([hidden])');
  }
  function showUpdate(manual=false) {
    const menu = document.querySelector('#dock-menu [data-destination=update]');
    const available = !!safe();
    if (menu) menu.hidden = !available;
    if (!available) {
      panel?.remove();
      panel = null;
      return;
    }
    if (panel || (!manual && deferred===offered) || !document.body) return;
    // Keep the notice independent of game dialogs, key handlers and table zoom.
    panel = document.createElement('div');
    panel.id='dock-update';
    const root=panel.attachShadow({mode:'open'});
    root.innerHTML=`<style>
      :host{all:initial;position:fixed;top:max(10px,env(safe-area-inset-top));left:50%;transform:translateX(-50%);z-index:20000}
      aside{display:flex;align-items:center;gap:10px;white-space:nowrap;border-radius:15px;padding:8px 9px 8px 18px;
        background:white;color:#172130;box-shadow:0 6px 24px #0e22333b,0 0 0 1px #18234220;
        font:15px/1.4 system-ui,-apple-system,"Microsoft YaHei",sans-serif}
      button{font:inherit;font-weight:500;cursor:pointer;color:#275daf;border:0;border-radius:9px;background:white;padding:9px 12px}
      button:last-child{color:white;background:#145bd7}button:hover{filter:brightness(.94)}
    </style><aside role="region" aria-label="游戏更新"><strong role="status">有新版本</strong><button>稍后</button><button>更新并继续</button></aside>`;
    for(const type of ['keydown','keyup','pointerdown','click'])root.addEventListener(type,e=>e.stopPropagation());
    const [later,apply]=root.querySelectorAll('button');
    function dismiss(){
      deferred=offered;
      try{sessionStorage.setItem(releaseKey,offered);}catch{}
      panel?.remove();panel=null;
    }
    later.onclick=dismiss;
    root.addEventListener('keydown',e=>{if(e.key==='Escape')dismiss();});
    apply.onclick=()=>{
      if (!safe() || !apply.isConnected) return;
      switching=true;
      dismiss();
      location.reload();
    };
    document.body.append(panel);
  }
  function setUpdateWindow(value) {
    ready = !!value;
    if(offered || panel)showUpdate();
  }
  function mountHeader(options) {
    header = options;
    drawHeader();
  }
  function remember(account) {
    try {
      const prior = sessionStorage.getItem('hub.identity');
      if (prior !== account) {
        const prefixes = ['hub.', ...(profile?.storagePrefixes || [])].filter(Boolean);
        for (const key of Object.keys(sessionStorage)) {
          if (prefixes.some(prefix => key.startsWith(prefix))) sessionStorage.removeItem(key);
        }
      }
      if (account) sessionStorage.setItem('hub.identity', account);
    } catch {}
  }
  function exit(reason) {
    if (switching) return;
    switching = true;
    document.documentElement.hidden = true;
    remember('');
    const target = reason==='logout' && !profile?.guest ? home : '/';
    location.replace(target+'?reason='+encodeURIComponent(reason || 'expired'));
  }
  if (!profile) return exit('expired');
  remember(profile.id);
  try{deferred=sessionStorage.getItem(releaseKey)||'';}catch{}
  const options = { cache: 'no-store', credentials: 'same-origin', redirect: 'error' };
  async function verify() {
    if (switching || busy) return;
    busy = true;
    try {
      const res = await send('/_hub/me', options);
      if (!res.ok) {reachable=false;showUpdate();return;}
      const { user, reason, revision, release } = await res.json();
      if (user?.id !== profile.id || revision !== profile.revision) return exit(reason || 'replaced');
      reachable=true;
      const newer = profile.release && release && release!==profile.release ? release : '';
      if(offered!==newer){panel?.remove();panel=null;offered=newer;}
      showUpdate();
      if(user.name !== profile.name) {
        profile.name = user.name;
        drawHeader();
        window.dispatchEvent(new CustomEvent('gamedock:profile',{detail:{name:user.name}}));
      }
    } catch {
      // The game handles temporary network loss and keeps the seat.
      reachable=false;
      showUpdate();
    } finally { busy = false; }
  }
  async function post(route, values) {
    const res = await send('/_hub/' + route, { ...options, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Page-Session':profile.revision },
      body: JSON.stringify(values) });
    const reply = await res.json();
    if (res.status === 401) exit(reply.code);
    if (!res.ok) throw new Error(reply.error || '暂时无法连接服务器，请稍后再试。');
    return reply;
  }
  async function navigate(key) {
    if (navigating || switching) return;
    if (key==='update')return showUpdate(true);
    navigating = true;
    try {
      if (await header?.beforeNavigate?.(key) === false) return;
      if (key === 'logout') {
        await post('logout', {});
        return exit('logout');
      }
      const account = new URL('/account',location.origin);
      if (location.pathname !== '/') account.searchParams.set('from',location.pathname);
      const links = {
        account:account.href,password:account.href+'#password',
        home,rooms:home+'rooms',history:home+'history',admin:home+'admin',codes:home+'#codes'
      };
      const target = profile.guest && key!=='history' ? links.account : links[key];
      if (!target || switching) return;
      if (key==='history' && location.hash.startsWith('#replay=')) location.replace(target);
      else location.assign(target);
    } catch (error) {
      if (!switching) window.alert(error.message || '操作未完成，请重试。');
    } finally { navigating = false; }
  }
  window.GameHub = Object.freeze({ ...profile,
    get name() { return profile.name; },
    mountHeader,setUpdateWindow,
    home:()=>navigate('home'),
    account:()=>navigate('account'),
    history:()=>navigate('history'),
    logout:()=>navigate('logout'),
    async invite(room, buyin) { return (await post('invite', { room, buyin })).url; }
  });
  window.fetch = async (resource, init) => {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return send(resource, init);
    const headers = new Headers(init?.headers ?? (resource instanceof Request ? resource.headers : {}));
    headers.set('X-Page-Session',profile.revision);
    const res = await send(resource, {...init, headers});
    if (res.status === 401) await verify();
    return res;
  };
  setInterval(() => { if (!document.hidden) verify(); }, 7000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) verify(); });
  window.addEventListener('pageshow', e => { if (e.persisted) verify(); });
  window.addEventListener('online', verify);
  window.addEventListener('offline',()=>{reachable=false;showUpdate();});
  window.addEventListener('focus', verify);
})();
