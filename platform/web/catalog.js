import {main, modal, dialog, submit, feedback, html, symbol, gameURL, art, appIcon, roomInfo, message, empty} from './ui.js';

function gameCover(game) {
  const count = game.min === game.max ? `${game.max} 人` : `${game.min}–${game.max} 人`;
  const players = game.min && game.max ? `<span>真人 ${count}</span>` : '';
  return `<a href="${html(gameURL(game))}" class="game ${html(game.id)}" data-game="${html(game.id)}" data-art="${html(game.art)}">
    <div class="game-copy">
      <div><h2>${html(game.name)}</h2>${game.title && game.title !== game.name ? `<p>${html(game.title)}</p>` : ''}</div>
      <div class="game-foot">${players}${symbol('arrow')}</div>
    </div>
    ${art(game,true)}
  </a>`;
}

function joinRoom(catalog, request) {
  dialog('加入房间', `<form id="find-room" method="post">
    <div class="field">
      <label for="room-code">房间号</label>
      <input id="room-code" name="code" autocapitalize="characters" autocomplete="off" spellcheck="false"
        placeholder="6 位字母或数字" required maxlength="6">
    </div>
    ${submit('加入房间')}
    <div id="matches" hidden></div>
  </form>`);
  const form = modal.querySelector('#find-room');
  const code = form.elements.code;
  const results = form.querySelector('#matches');
  const button = form.querySelector('[type=submit]');
  code.focus();
  code.addEventListener('input', () => {
    code.value = code.value.toUpperCase().replace(/\s/g,'');
    form.querySelector('[role=alert]').textContent = '';
    results.hidden = true;
    button.hidden = false;
  });
  form.addEventListener('submit',async event => {
    event.preventDefault();
    if (button.disabled || button.hidden) return;
    if (!/^[A-Z0-9]{6}$/.test(code.value)) {
      form.querySelector('[role=alert]').textContent = '请输入 6 位房间号。';
      return;
    }
    const value = code.value;
    button.disabled = true;
    try {
      const {matches,unavailable=[]} = await request('find',{code:value});
      if (!form.isConnected || !modal.open || code.value !== value) return;
      const choices = matches.filter(match=>match.url && gameURL(catalog.get(match.game),match.url));
      if (choices.length === 1) return location.assign(gameURL(catalog.get(choices[0].game),choices[0].url));
      if (!choices.length) {
        form.querySelector('[role=alert]').textContent = unavailable.length
          ? unavailable.map(key=>catalog.get(key)?.name || key).join('、')+' 暂时无法查询，请稍后重试。'
          : '没有可加入的房间，请核对房间号。';
        return;
      }
      results.innerHTML = choices.map(match => {
        const game = catalog.get(match.game);
        return `<a class="line" href="${html(gameURL(game,match.url))}">${appIcon(game)}
          <strong>${html(game.name)}</strong>${symbol('next')}</a>`;
      }).join('');
      results.hidden = false;
      button.hidden = true;
    } catch (error) {
      feedback(form,error);
    } finally {
      button.disabled = false;
    }
  });
}

function currentRoom(room,game) {
  const label = [game.name,!room.solo && room.code].filter(Boolean).map(html).join(' · ');
  return `<a class="line" href="${html(gameURL(game,room.url))}">
    ${appIcon(game)}
    <div class="grow"><strong>${label}</strong><p>${html(roomInfo(room))}</p></div>
    <span class="link">继续${symbol('next')}</span>
  </a>`;
}

function lobby({request,catalog,user}) {
  if (user.guest) return;
  main.innerHTML = `<div class="page-title"><h1>游戏大厅</h1><div class="tools"></div></div>
    <div id="active"></div>
    <nav class="games" aria-label="选择游戏"></nav>
    ${message}<button id="retry-lobby" hidden>重新加载</button>`;
  const deck = main.querySelector('.games');
  const active = main.querySelector('#active');
  const tools = main.querySelector('.tools');
  const retry = main.querySelector('#retry-lobby');
  let lastCatalog, lastRooms, loading = false;
  function render(unavailable=[]) {
    const games = Array.from(catalog.values()).filter(game=>gameURL(game));
    const stamp = JSON.stringify([games,unavailable]);
    if (lastCatalog===stamp) return;
    lastCatalog = stamp;
    deck.innerHTML = games.length ? games.map(gameCover).join('') : empty('暂无可用游戏');
    for (const link of deck.querySelectorAll('.game')) {
      if (!unavailable.includes(link.dataset.game)) continue;
      link.removeAttribute('href');
      link.setAttribute('aria-disabled','true');
      link.querySelector('.game-foot').textContent = '暂不可用';
    }
    const canJoin = games.some(game=>game.capabilities?.includes('rooms'));
    tools.innerHTML = canJoin ? `<button class="compact primary" id="join-room">${symbol('join')}加入房间</button>` : '';
    if (canJoin) tools.firstElementChild.onclick = () => joinRoom(catalog, request);
  }
  render();
  async function refresh() {
    if (loading || !deck.isConnected) return;
    loading = true;
    retry.hidden = true;
    try {
      const data = await request('lobby');
      if (!deck.isConnected) return;
      if (Array.isArray(data.games)) {
        catalog.clear();
        data.games.forEach(game=>catalog.set(game.id,game));
        render(data.unavailable);
      }
      const rooms = data.rooms.filter(room=>room.url && gameURL(catalog.get(room.game),room.url));
      const markup = `${data.maintenance ? '<p class="service-note">维护中，暂时无法创建新房间。</p>' : ''}
        ${rooms.length ? `<div class="list">${rooms.map(room=>currentRoom(room,catalog.get(room.game))).join('')}</div>` : ''}`;
      if (markup!==lastRooms) {
        active.innerHTML = markup;
        lastRooms = markup;
      }
      if (!main.hasAttribute('aria-busy')) main.querySelector('[role=alert]').textContent = '';
    } catch (error) {
      if (!deck.isConnected) return;
      retry.hidden = false;
      feedback(main,error);
    } finally {
      loading = false;
    }
  }
  retry.onclick = refresh;
  refresh();
  return refresh;
}

export { lobby };
