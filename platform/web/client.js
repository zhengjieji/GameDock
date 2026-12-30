// Loaded before each game's scripts, only on an authenticated response.
(() => {
  'use strict';
  const profile = /*SESSION*/null;
  const send = window.fetch.bind(window);
  let switching = false, busy = false;
  const home = profile && new URL('/',profile.homeUrl).href;
  let header, navigating = false;
  function drawHeader() {
    if (header) window.DockHeader.mount({...header,home,user:profile,game:true,navigate});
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
  const options = { cache: 'no-store', credentials: 'same-origin', redirect: 'error' };
  async function verify() {
    if (switching || busy) return;
    busy = true;
    try {
      const res = await send('/_hub/me', options);
      if (!res.ok) return;
      const { user, reason, revision } = await res.json();
      if (user?.id !== profile.id || revision !== profile.revision) return exit(reason || 'replaced');
      if(user.name !== profile.name) {
        profile.name = user.name;
        drawHeader();
        window.dispatchEvent(new CustomEvent('gamedock:profile',{detail:{name:user.name}}));
      }
    } catch {
      // The game handles temporary network loss and keeps the seat.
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
    mountHeader,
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
  window.addEventListener('focus', verify);
})();
