'use strict';
// A child study tab may inherit the current session. The account key
// never enters storage. Seat credentials stay on the game tab.
(() => {
  const auth='/api/auth/session', slot='pokerlab.auth.v1', seat='pokerlab.seat.v1';
  const recentKey='pokerlab.recent.v1';
  // In anonymous mode a job ID is private to this tab. Never enumerate
  // other users' jobs or carry IDs into a review opened in another tab.
  const studyKey='pokerlab.tableStudies.v1';
  const validJob=id=>typeof id==='string'&&/^[0-9a-f]{32}$/.test(id);
  function tableJobs(){
    if(current||token||pending)return [];
    try{
      const ids=JSON.parse(sessionStorage.getItem(studyKey));
      if(Array.isArray(ids))return [...new Set(ids.filter(validJob))].slice(0,32);
    }catch{}
    return [];
  }
  function rememberJob(id){
    if(current||token||pending||!validJob(id))return;
    try{
      const ids=[id,...tableJobs().filter(key=>key!==id)].slice(0,32);
      sessionStorage.setItem(studyKey,JSON.stringify(ids));
    }catch{}
  }
  function clearStudies(){
    try{sessionStorage.removeItem(studyKey);}catch{}
  }
  const native=window.fetch.bind(window);
  const hub=window.GameHub;
  const hosted=typeof hub?.mountHeader==='function';
  if(hosted)document.documentElement.classList.add('poker-hosted');
  let guard=()=>true;
  let saved={}, token='', current=null, pending=false;
  try { saved=JSON.parse(sessionStorage.getItem(slot))||{}; token=saved.session||''; } catch {}
  if(hub)token='';
  const dom=new Promise(resolve=>document.addEventListener('DOMContentLoaded',resolve,{once:true}));
  function headers() { return token ? {'X-Session':token} : {}; }
  async function identity(method='GET', body) {
    const response=await native(auth,{method,redirect:'error',cache:'no-store',
      headers:{...headers(),'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
    if(!response.ok) throw Object.assign(Error(response.status===429?'尝试过多，请稍后再试':response.status===401?'账号或密钥有误':'登录服务不可用'),{status:response.status});
    return response.json();
  }
  function forgetRecent(){
    clearStudies();
    try { sessionStorage.removeItem(recentKey); }catch{}
    window.dispatchEvent(new Event('pokerlab-account-reset'));
  }
  function clear(full) {
    if(full||token||saved.username)forgetRecent();
    token='';current=null;
    try { sessionStorage.removeItem(slot); if(full)sessionStorage.removeItem(seat); }catch{}
  }
  function login(message='') {
    if(pending)return;
    pending=true;
    // A study tab may have been left open when another tab signed out.
    // Keep stale account names, cards and results out of the login view,
    // including while a late response finishes rendering its panel.
    document.body.classList.add('account-locked');
    for(const panel of document.querySelectorAll('dialog[open]'))panel.close();
    forgetRecent();
    if(hub){
      const retry=document.createElement('button');
      retry.id='resumeLogin';
      retry.textContent=message?'连接中断，重新连接':'重新登录';
      retry.onclick=()=>location.reload();
      document.body.prepend(retry);
      return;
    }
    const el=document.createElement('dialog');
    el.id='accountLogin';
    el.innerHTML=`<form><h2>登录 PokerLab</h2><label>账号<input id="accountName" name="username" autocomplete="username" required maxlength="80"></label>
      <label>访问密钥<input id="accountKey" name="key" type="password" autocomplete="current-password" required maxlength="512"></label>
      <small>使用公共设备时，请先离桌再退出账号。</small>
      <span role="alert" class="error"></span>
      <button class="primary" type="submit">登录</button></form>`;
    const form=el.querySelector('form'), notice=el.querySelector('[role=alert]'), submit=form.querySelector('button');
    notice.textContent=message;
    form.elements.username.value=saved.username||'';
    el.oncancel=e=>e.preventDefault();
    form.onsubmit=async e=>{
      e.preventDefault(); submit.disabled=true;notice.textContent='';
      try {
        const data=await identity('POST',Object.fromEntries(new FormData(form)));
        form.elements.key.value='';
        if(!data.session) throw Error('服务器未返回会话，请刷新');
        if(saved.username!==data.username) sessionStorage.removeItem(seat);
        sessionStorage.setItem(slot,JSON.stringify({username:data.username,session:data.session}));
        if(data.role==='analyst' && location.pathname==='/') location.replace('/lab');
        else if(data.role==='player' && location.pathname!=='/') location.replace('/');
        else location.reload();
      } catch(err) { submit.disabled=false;notice.textContent=err.message; }
    };
    document.body.append(el);el.showModal();
  }
  function activate(data) {
    if(hosted){
      const host=document.querySelector('body > header');
      const links=Array.from(host.querySelector('.links').children);
      const player=data.role==='player';
      // The room-only role can still replay hands, but has no study endpoints.
      const nav=hub.guest?[]:links.filter(link=>
        !player||link.id==='load-history'||link.pathname==='/');
      for(const link of nav){
        if(link.tagName!=='A')continue;
        link.addEventListener('click',async event=>{
          if(event.defaultPrevented||event.button||event.ctrlKey||event.metaKey||event.altKey||event.shiftKey)return;
          event.preventDefault();
          if(link.href===location.href)return;
          if(await guard('study'))location.assign(link.href);
        });
      }
      const tools=Array.from(host.querySelectorAll('#help'));
      hub.mountHeader({host,nav,tools,title:'德州扑克',beforeNavigate:destination=>guard(destination)});
      return;
    }
    const bar=document.createElement('div');
    bar.id='accountBar';
    const roles={member:'全功能',player:'对战',analyst:'研究'};
    const label=document.createElement('span');
    label.textContent=data.username+' · '+(roles[data.role]||data.role);
    const out=document.createElement('button');
    out.textContent='退出账号';out.className='plain';
    out.title='请先离桌。退出账号会清除本标签页的座位凭据，不会自动离桌。';
    out.onclick=async()=>{
      out.disabled=true;
      try {
        await identity('DELETE'); clear(true); location.reload();
      }
      catch {label.textContent='未能撤销会话，请检查网络并重试'; out.disabled=false;}
    };
    bar.append(label,out);
    document.body.prepend(bar);
    for(const link of document.querySelectorAll('.links a')) {
      const desk=new URL(link.href).pathname==='/';
      if((data.role==='player'&&!desk)||(data.role==='analyst'&&desk)) link.hidden=true;
    }
  }

  const ready=identity().then(async data=>{
    if(!data.required){clear(false);return true;}
    clearStudies();
    await dom;
    if(!data.authenticated){ clear(false); login(); return false; }
    if(hub&&hub.id!==data.username){clear(true);login();return false;}
    if(hosted&&data.role==='player'&&location.pathname!=='/'){
      location.replace('/');
      return false;
    }
    if(hub&&saved.username!==data.username){
      clear(true);
      try{sessionStorage.setItem(slot,JSON.stringify({username:data.username}));}catch{}
    }else if(saved.username!==data.username)forgetRecent();
    current=data;activate(data);return true;
  }).catch(async()=>{await dom;login('无法检查会话，请检查网络后刷新');return false;});
  function openStudy(path,exercise){
    if(pending||current?.role==='player')return false;
    // Drop the copied seat while this new same-origin document is still
    // empty. No login or seat data is sent through a URL or message.
    const tab=window.open('about:blank','_blank');
    if(!tab)return false;
    try{
      tab.opener=null;
      tab.sessionStorage.removeItem(seat);
      tab.sessionStorage.removeItem(recentKey);
      tab.sessionStorage.removeItem(studyKey);
      if(exercise)tab.sessionStorage.setItem('pokerlab.call.practice.v1',JSON.stringify(exercise));
      tab.location.replace(path);
      return true;
    }catch{tab.close();return false;}
  }
  function openLab(fragment){
    return (fragment==='ranges'||fragment==='turns'||/^(practice|review|retrain)-[a-f0-9]{32}$/.test(fragment))&&openStudy('/lab#'+fragment);
  }
  function openCallTool({scenario,ranges}){
    return openStudy('/tools#call-equity',{scenario,ranges,model:'uniform'});
  }
  window.riverAccount={ready,openLab,openCallTool,recentKey,tableJobs,rememberJob,clearStudies,
    guardNavigation(callback){guard=callback;},
    get canStudy(){return !pending&&current?.role!=='player';},
    get username(){return current?.username??null;},
    ticket:seat=>token&&current?{...seat,session:token}:seat};
  window.fetch=async(input,init={})=>{
    const url=new URL(input instanceof Request?input.url:input,location.href);
    if(url.origin!==location.origin||!url.pathname.startsWith('/api/'))return native(input,init);
    if(!await ready||pending)throw Error('请先登录');
    if(!current)return native(input,init);
    const h=new Headers(init.headers||(input instanceof Request?input.headers:undefined));
    if(hub)h.delete('X-Session');
    else h.set('X-Session',token);
    const response=await native(input,{...init,headers:h,redirect:'error'});
    if(response.status===401&&!pending) {
      const info=await identity().catch(e=>{
        if(hub&&e.status===401)return {authenticated:false};
        throw e;
      });
      if(hub&&(!info.authenticated||info.username!==hub.id)){
        clear(true);login();location.reload();throw Error('请重新登录');
      }
      if(!info.authenticated){ clear(false);login('会话已过期，请重新登录'); throw Error('请重新登录'); }
    }
    return response;
  };
})();
