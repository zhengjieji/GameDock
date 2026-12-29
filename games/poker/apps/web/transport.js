'use strict';
// Read-only stream. Commands use HTTP with the original sequence, even after reconnect.
(() => {
  let socket=null, owner=null, nextTry=0, refresh=0, healthy=false;
  function maintain() {
    if (ticket!==owner) {
      const old=socket;
      socket=null; owner=ticket; healthy=false; nextTry=0; refresh=0;
      if (old) old.close();
    }
    if (!owner) return;
    const now=Date.now();
    if (now>=refresh) { poll(); refresh=now+(healthy?8000:550); }
    if (!window.WebSocket || socket || now<nextTry) return;
    nextTry=now+3000;
    const seat=owner;
    let ws;
    try { ws=new WebSocket((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'/api/ws'); }
    catch { return; }
    socket=ws;
    ws.onopen=()=>{ if(ticket===seat) ws.send(JSON.stringify(window.riverAccount.ticket(seat))); else ws.close(); };
    ws.onmessage=ev=>{
      if(seat!==ticket || socket!==ws) return;
      try {
        const v=JSON.parse(ev.data);
        if(v.room!==seat.room || !Number.isSafeInteger(v.seq)) throw Error();
        healthy=true; refresh=Date.now()+8000;
        if(!working) accept(v); else refresh=0;
      } catch { ws.close(); }
    };
    ws.onclose=()=>{
      if(socket!==ws)return;
      if(healthy&&ticket===seat)cancelPendingActions();
      socket=null; healthy=false; refresh=0; nextTry=Date.now()+1600;
    };
  }
  window.riverAccount.ready.then(ok=>{if(ok){setInterval(maintain,180);maintain();}});
})();
