import {main, modal, dialog, submit, feedback, html, symbol, gameURL, art, appIcon, roomInfo, message, empty, number} from './ui.js';

function gameCover(game) {
  const count = game.min === game.max ? `${game.max} 人` : `${game.min}–${game.max} 人`;
  const players = game.min && game.max ? `<span>${count}</span>` : '';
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
        placeholder="6 位房间号" required maxlength="6">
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
          ? unavailable.map(key=>catalog.get(key)?.name || key).join('、')+'暂时无法查询房间，请稍后再试。'
          : '未找到可加入的房间，请核对房间号。';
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
    <span class="link">返回房间${symbol('next')}</span>
  </a>`;
}

function roomBrowser({catalog,request,refresh}) {
  const section = main.querySelector('#public-rooms');
  section.innerHTML = `<div class="room-tools">
    <h2 id="rooms-title">公开房间</h2>
    <div class="room-filter">
      <label>${symbol('search')}<input id="room-search" type="search" maxlength="48" autocomplete="off"
        aria-label="搜索房间号或房主昵称" placeholder="房间号或房主昵称"></label>
      <select id="room-game" aria-label="筛选游戏"></select>
    </div>
    <button id="refresh-rooms" aria-label="刷新房间" title="刷新房间">${symbol('refresh')}</button>
  </div>
  <div class="room-results list" aria-live="polite"></div>
  <p role="alert" class="error"></p>`;
  const list = section.querySelector('.room-results');
  const search = section.querySelector('#room-search');
  const picker = section.querySelector('#room-game');
  const reload = section.querySelector('#refresh-rooms');
  const alert = section.querySelector('[role=alert]');
  let rooms = [], unavailable = [], joining = false, lastRows, lastOptions;
  function display() {
    const match = search.value.trim().toLowerCase();
    const filtered = rooms.filter(room => {
      const name = catalog.get(room.game).name;
      return (!picker.value || picker.value === room.game) &&
        [room.host,room.code,name].some(text=>text.toLowerCase().includes(match));
    });
    const rows = filtered.map(room => {
      const game = catalog.get(room.game);
      const count = room.humans + room.bots;
      const stake = room.buy_in ? ` · 买入 ${number(room.buy_in)}` : '';
      return `<div class="line public-room">
        ${appIcon(game)}
        <div class="grow"><strong>${html(game.name)}</strong><span class="room-number">${html(room.code)}</span>
          <p>房主 ${html(room.host)}${stake}</p></div>
        <span class="room-seats">${count} / ${room.capacity} 人</span>
        <button data-join-room="${html(room.code)}" data-game="${html(room.game)}"
          data-listing="${html(room.id)}" aria-label="加入${html(game.name)}房间 ${html(room.code)}">加入</button>
      </div>`;
    });
    const offline = picker.value ? unavailable.includes(picker.value) : unavailable.length && !rooms.length;
    const markup = rows.join('') || empty(offline ? '暂时无法查询房间' :
      match || picker.value ? '没有符合条件的房间' : '暂无可加入的房间');
    if (markup !== lastRows) {
      list.innerHTML = markup;
      lastRows = markup;
    }
    section.classList.toggle('vacant',!rooms.length && !match && !picker.value && !search.value);
  }
  search.oninput = picker.onchange = () => {
    alert.textContent = '';
    display();
  };
  reload.onclick = () => {
    alert.textContent = '';
    refresh();
  };
  list.onclick = async event => {
    const button = event.target.closest('[data-join-room]');
    if (!button || joining) return;
    const {game,joinRoom:code,listing} = button.dataset;
    alert.textContent = '';
    joining = button.disabled = true;
    try {
      const {matches} = await request('find',{game,code,listing});
      if (!section.isConnected) return;
      const route = matches.find(item=>item.game===game && item.url);
      const url = route && gameURL(catalog.get(game),route.url);
      if (url) return location.assign(url);
      alert.textContent = '该房间已不可加入，请选择其他房间。';
    } catch (error) {
      feedback(section,error);
    } finally {
      joining = button.disabled = false;
    }
    refresh();
  };
  return {
    busy(value) { reload.disabled = value; },
    update(data) {
      const games = [...catalog.values()].filter(game=>gameURL(game) && game.capabilities?.includes('rooms'));
      section.hidden = !games.length;
      const options = games.map(game=>`<option value="${html(game.id)}">${html(game.name)}</option>`).join('');
      if (options!==lastOptions) {
        const previous = picker.value;
        picker.innerHTML = '<option value="">全部游戏</option>'+options;
        if (games.some(game=>game.id===previous)) picker.value = previous;
        lastOptions = options;
      }
      unavailable = data.unavailable || [];
      rooms = (data.publicRooms || []).filter(room=>games.some(game=>game.id===room.game))
        .sort((a,b)=>a.game.localeCompare(b.game) || a.code.localeCompare(b.code));
      display();
    }
  };
}

function lobby({request,catalog,user}) {
  if (user.guest) return;
  main.innerHTML = `<div class="page-title"><h1>游戏大厅</h1><div class="tools"></div></div>
    <div id="active"></div>
    <nav class="games" aria-label="选择游戏"></nav>
    ${message}<button id="retry-lobby" hidden>重新加载</button>
    <section id="public-rooms" aria-labelledby="rooms-title" hidden></section>`;
  const browser = roomBrowser({catalog,request,refresh});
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
    deck.innerHTML = games.length ? games.map(gameCover).join('') : empty('暂无游戏');
    for (const link of deck.querySelectorAll('.game')) {
      if (!unavailable.includes(link.dataset.game)) continue;
      link.removeAttribute('href');
      link.setAttribute('aria-disabled','true');
      link.querySelector('.game-foot').textContent = '暂不可用';
    }
    const canJoin = games.some(game=>game.capabilities?.includes('rooms'));
    tools.innerHTML = canJoin ? `<button class="compact primary" id="join-room">${symbol('join')}输入房间号</button>` : '';
    if (canJoin) tools.firstElementChild.onclick = () => joinRoom(catalog, request);
  }
  render();
  async function refresh() {
    if (loading || !deck.isConnected) return;
    loading = true;
    browser.busy(true);
    retry.hidden = true;
    try {
      const data = await request('lobby');
      if (!deck.isConnected) return;
      if (Array.isArray(data.games)) {
        catalog.clear();
        data.games.forEach(game=>catalog.set(game.id,game));
        render(data.unavailable);
      }
      browser.update(data);
      const rooms = data.rooms.filter(room=>room.url && gameURL(catalog.get(room.game),room.url));
      const markup = `${data.maintenance ? '<p class="service-note">维护期间暂停创建房间。</p>' : ''}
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
      browser.busy(false);
    }
  }
  retry.onclick = refresh;
  refresh();
  return refresh;
}

export { lobby };
