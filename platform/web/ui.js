// Shared controls and formatting for the account and game pages.
function html(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[c]);
}
function icon(path) {
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
}

const message = '<p role="alert" class="error"></p>';
const notice = '<p role="status" class="notice"></p>';
const submit = label => `${message}<button type="submit" class="primary">${label}</button>`;


const paths = {
  arrow:'M5 12h14m-6-6 6 6-6 6',
  next:'m9 5 7 7-7 7',
  close:'M6 6l12 12M18 6 6 18',
  refresh:'M20 4v6h-6M20 10A8.5 8.5 0 1 0 19.5 16',
  join:'M11 4h7q2 0 2 2v12q0 2-2 2h-7M3 12h12m-5-5 5 5-5 5',
  invite:'M3 20c0-7 13-7 13 0M13 8a3.7 3.7 0 1 1-7.4 0A3.7 3.7 0 1 1 13 8M19 8v6m-3-3h6',
  play:'M7 5a1 1 0 0 1 1.5-.9l11.3 7a1 1 0 0 1 0 1.8l-11.3 7A1 1 0 0 1 7 19Z',
  search:'M17.5 10.5a7 7 0 1 1-14 0a7 7 0 1 1 14 0M16 16l5 5',
  previous:'m15 5-7 7 7 7',
  rooms:'M3 20h18M6 20V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v15M14 12h.5'
};
function symbol(name) {
  return icon(paths[name]);
}
const main = document.querySelector('#content');
const modal = document.querySelector('dialog');
function feedback(root, error) {
  const output = root.querySelector('[role=alert]');
  if (output) output.textContent = error.result?.error || '暂时无法连接，请稍后重试。';
}
function number(value) {
  return Number.isFinite(value) ? value.toLocaleString('zh-CN',{maximumFractionDigits:2}) : '—';
}
function signed(value) {
  return (value > 0 ? '+' : '') + number(value);
}
function time(stamp) {
  return Number.isFinite(stamp) ? new Date(stamp * 1000).toLocaleString('zh-CN', {
    year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false
  }) : '—';
}
function empty(text) {
  return `<p class="empty">${html(text)}</p>`;
}
function dialog(title, content) {
  const saved = main.querySelector('.notice');
  if (saved) saved.textContent = '';
  modal.innerHTML = `<div class="stack">
    <div class="bar dialog-title"><h2 id="dialog-title">${html(title)}</h2>
      <button class="close" aria-label="关闭" data-action="close">${symbol('close')}</button>
    </div>
    ${content}
  </div>`;
  if (!modal.open) modal.showModal();
}
modal.addEventListener('close', () => { if (!modal.open) modal.replaceChildren(); });
modal.addEventListener('cancel', event => {
  if (modal.getAttribute('aria-busy') === 'true') event.preventDefault();
});

function gameURL(game, target = game?.url) {
  try {
    const url = new URL(target, game.url);
    if (url.origin === new URL(game.url).origin && url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {}
  return '';
}
function art(game,compact=false) {
  const key = game?.art || (game ? 'generic' : 'cards');
  const template = document.getElementById('art-' + key) || document.getElementById('art-generic');
  const svg = template.content.querySelector('.art').cloneNode(true);
  if (compact) svg.setAttribute('viewBox','34 0 312 236');
  return svg.outerHTML;
}
function appIcon(game) {
  return `<span class="app-icon" data-art="${html(game?.art)}">${art(game,true)}</span>`;
}
function roomInfo(room) {
  const phase = {waiting:'等待中',playing:'对局中',between:'局间休息',finished:'已结束'}[room.phase];
  const participants = Number.isFinite(room.humans) && Number.isFinite(room.bots) && Number.isFinite(room.capacity)
    ? `${room.humans + room.bots}/${room.capacity} 人` : '';
  return [phase,room.solo ? '单人' : participants,room.host ? '房主' : '',room.buy_in ? `买入 ${number(room.buy_in)}` : ''].filter(Boolean).join(' · ');
}

export { main, modal, html, icon, symbol, dialog, feedback, number, signed, time, empty, gameURL,
  art, appIcon, roomInfo, message, notice, submit };
