import {main, modal, dialog, feedback, html, symbol, gameURL, appIcon, message, empty, number, signed, time} from './ui.js';

const modes = {all:'全部对局',human:'真人对局',mixed:'人机混合局',solo:'单人对局'};
const ranks = ['','头游','二游','三游','末游'];
const metrics = {
  gd: {
    summary: s => [Number.isFinite(s.first) && `头游 ${number(s.first)} 次`],
    result: p => ranks[p.rank] || (p.win ? '胜' : '负'),
    detail: (player, record) => {
      const p = player === record ? record.players.find(seat => seat.me) || player : player;
      if ([1,2,3].includes(p.ace_try)) {
        const outcome = p.actual_delta === -12 ? '退回 2' : p.win && p.delta >= 2 ? '成功' : '未通过';
        return `第 ${p.ace_try} 次翻山 · ${outcome}`;
      }
      if (Number.isFinite(p.actual_delta)) return p.actual_delta > 0 ? `升 ${number(p.actual_delta)} 级` : '';
      return p.delta === 3 ? '双上' : '';
    }
  },
  poker: {
    summary: s => [Number.isFinite(s.net) && `${signed(s.net)} 筹码`,
      Number.isFinite(s.bb) && `${signed(s.bb)} BB`],
    result: p => signed(p.delta),
    detail: (p,game) => game.bb > 0 && Number.isFinite(p.delta) ? `${signed(p.delta/game.bb)} BB` : ''
  },
  ddz: {
    summary: s => [Number.isFinite(s.upgrades) && `${signed(s.upgrades)} 分`],
    result: p => p.win ? '胜' : '负',
    detail: p => `${signed(p.delta)} 分`
  },
  sss: {
    summary: s => [Number.isFinite(s.upgrades) && `${signed(s.upgrades)} 水`],
    result: p => `${signed(p.delta)} 水`,
    detail: p => Number.isFinite(p.rank) ? `第 ${number(p.rank)} 名` : ''
  },
  generic: {
    summary: () => [],
    result: p => Number.isFinite(p.rank) ? `第 ${number(p.rank)} 名` : p.win === true ? '胜' : p.win === false ? '负' : '—',
    detail: p => Number.isFinite(p.delta) ? signed(p.delta) : ''
  }
};
const renderer = game => Object.hasOwn(metrics,game?.art) ? metrics[game.art] : metrics.generic;

function score(player,record,game) {
  const style = renderer(game);
  const detail = style.detail(player,record);
  const trend = game?.art === 'poker' ? Math.sign(player.delta) : player.win ? 1 : 0;
  return `<div class="score ${trend > 0 ? 'win' : trend < 0 ? 'loss' : ''}">
    <strong>${style.result(player)}</strong>${detail ? `<p>${detail}</p>` : ''}
  </div>`;
}

function summaryLine(row,game) {
  const facts = [Number.isFinite(row.played) && `${number(row.played)} ${game?.art === 'poker' ? '手' : game?.art === 'gd' ? '副' : '局'}`,
    Number.isFinite(row.wins) && `${number(row.wins)} 胜`, ...renderer(game).summary(row)];
  return `<div class="summary-line"><strong>${html(game?.name || row.game)}</strong>
    <span>${facts.filter(Boolean).join(' · ')}</span></div>`;
}
function descriptor(record) {
  return [modes[record.mode],record.mode !== 'solo' && record.room].filter(Boolean).map(html).join(' · ');
}

function exportResult(item) {
  // Keep the export personal. The roster and private replay link stay in the page.
  const {id,game,room,ended,mode,win,rank,delta,bb} = item;
  const result = {id,game,room,ended,mode,win,rank,delta,bb};
  const own = item.players.find(p => p.me);
  if (Number.isFinite(own?.actual_delta)) result.actual_delta = own.actual_delta;
  if (own?.ace_try) result.ace_try = own.ace_try;
  const file = new Blob([JSON.stringify(result,null,2)+'\n'],{type:'application/json'});
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = `GameDock-${game}-${id}.json`;
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}

function detail(item,game) {
  const url = item.replay_url && gameURL(game,item.replay_url);
  const ownTeam = item.players.find(player=>player.me)?.team;
  const participants = item.players.map(p=>`<div class="line">
    <div class="grow"><strong>${html(p.name)}</strong>${p.me ? '<span class="mine">我</span>' : ''}
    ${p.bot ? '<span class="dim">电脑</span>' : ''}
    ${ownTeam != null && p.team != null ? `<p>${p.team === ownTeam ? '我方' : '对方'}</p>` : ''}</div>
    ${score(p,item,game)}</div>`).join('');
  dialog(game?.name || item.game, `<p>${descriptor(item)}<br>${time(item.ended)}</p>
    <div>${participants || empty('暂无玩家信息')}</div>
    <div class="detail-actions">
      <button id="export-result">导出战绩</button>
      ${url ? `<a class="primary" href="${html(url)}">${symbol('play')}查看回放</a>` : ''}
    </div>`);
  modal.querySelector('#export-result').onclick = ()=>exportResult(item);
}
function historyPage({request,catalog,user}) {
  const games = [...catalog.values()].filter(game=>game.capabilities?.includes('history') &&
    (!user.guest || user.game === game.id));
  main.innerHTML = `<div class="page-title"><h1>我的战绩</h1><div class="tools">
    <select aria-label="游戏" id="history-game" ${games.length<2 ? 'hidden' : ''}>
      ${!user.guest ? '<option value="">全部游戏</option>' : ''}
      ${games.map(game=>`<option value="${html(game.id)}">${html(game.name)}</option>`).join('')}
    </select>
    <select aria-label="对局类型" id="history-mode">
      ${Object.entries(modes).map(([key,label])=>`<option value="${key}">${label}</option>`).join('')}
    </select></div></div><section id="history" aria-live="polite"></section>`;
  const game = main.querySelector('#history-game');
  const mode = main.querySelector('#history-mode');
  const container = main.querySelector('#history');
  const limit = 20;
  // A replay opens on another origin. Keep only its return position in this tab.
  const key = 'hub.review';
  let start = 0;
  try {
    const saved = JSON.parse(sessionStorage.getItem(key));
    sessionStorage.removeItem(key);
    if (saved && saved.uid===user.id && saved.until>Date.now() &&
        [...game.options].some(option=>option.value===saved.game) &&
        Object.hasOwn(modes,saved.mode) && Number.isSafeInteger(saved.offset) &&
        saved.offset>=0 && saved.offset%limit===0) {
      game.value = saved.game;
      mode.value = saved.mode;
      start = saved.offset;
    }
  } catch { /* Storage may be unavailable in private browsing. */ }
  let serial = 0;
  async function load(offset = 0) {
    const version = ++serial;
    const params = new URLSearchParams({mode:mode.value,offset,limit});
    if (game.value) params.set('game',game.value);
    container.setAttribute('aria-busy','true');
    try {
      const data = await request('history?' + params);
      if (!container.isConnected || serial !== version) return;
      const allowed = row => !user.guest || row.game===user.game;
      const entries = data.items.filter(allowed);
      if (!entries.length) {
        if (offset) return load(0);
        container.innerHTML = empty('暂无对局记录');
        return;
      }
      const summary = data.summary.filter(allowed).filter(row=>row.played > 0)
        .map(row=>summaryLine(row,catalog.get(row.game))).join('');
      container.innerHTML = `<div class="summary">${summary}</div>
        <div class="list">${entries.map((item,index)=>{
          const app = catalog.get(item.game);
          return `<button class="line record" data-record="${index}">
            ${appIcon(app)}<div class="grow"><strong>${html(app?.name || item.game)}</strong>
            <p>${descriptor(item)}</p></div>
            <time>${time(item.ended)}</time>${score(item,item,app)}${symbol('next')}
          </button>`;
        }).join('')}</div>
        ${data.total > limit ? `<div class="pager">
          <button aria-label="上一页" ${offset ? '' : 'disabled'}>${symbol('previous')}</button>
          <span>${Math.floor(offset/limit)+1} / ${Math.ceil(data.total/limit)}</span>
          <button aria-label="下一页" ${offset+limit<data.total ? '' : 'disabled'}>${symbol('next')}</button>
        </div>` : ''}`;
      container.querySelectorAll('[data-record]').forEach(button=>{
        const item = entries[Number(button.dataset.record)];
        button.onclick = ()=>{
          detail(item,catalog.get(item.game));
          modal.querySelector('a.primary')?.addEventListener('click',()=>{
            try {
              sessionStorage.setItem(key,JSON.stringify({uid:user.id,game:game.value,
                mode:mode.value,offset,until:Date.now()+3600000}));
            } catch { /* Opening the replay does not require storage. */ }
          });
        };
      });
      container.querySelectorAll('.pager button').forEach((button,index)=>{
        button.onclick = () => {
          load(offset + (index ? limit : -limit));
          main.scrollIntoView();
        };
      });
    } catch (error) {
      if (!container.isConnected || serial !== version) return;
      container.innerHTML = message + '<button>重新加载</button>';
      feedback(container,error);
      container.querySelector('button').onclick = ()=>load(offset);
    } finally {
      if (serial === version) container.removeAttribute('aria-busy');
    }
  }
  game.onchange = mode.onchange = ()=>load();
  load(start);
}

export { historyPage };
