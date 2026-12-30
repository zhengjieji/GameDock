'use strict';

// A room stays on one client version until all participating humans agree.
const tableUpdates = (() => {
  const build = document.querySelector('meta[name="gd-build"]')?.content || 'bundled';
  let replacing = false, pending = false, seen = get('update-seen', '', sessionStorage);
  const visible = () => dialog.open && dialog.classList.contains('update-sheet');
  const offered = r => isEnd(r) && r.update?.version && r.update.version !== build;
  // One automatic notice per seat and release. The command itself is still
  // bound to the exact settlement, even when a vote spans several deals.
  const key = r => [r.code, r.me, r.update.version].join('/');

  function follow(r) {
    if (tab !== 'table' || !auth || auth.code !== r?.code || !r.build || r.build === build) return false;
    if (replacing) return true;
    const url = new URL(location.href);
    if (url.searchParams.get('build') === r.build) {
      // A stale intermediary must not cause an endless refresh loop.
      if (!dialog.open) modal('未能加载新版本', btn('retry-build', '重新加载', 'primary'));
      return true;
    }
    storeHandLayout();
    save('seat', auth, sessionStorage);
    url.searchParams.set('build', r.build);
    replacing = true;
    location.replace(url.href);
    return true;
  }

  function entry(r) {
    if (!offered(r)) return '';
    return btn('open-update', r.update.confirmed[r.me] ? '更新进度' : '有新版本');
  }

  function refresh() {
    if (!visible() || !offered(room)) return;
    const { me, humans, away, names, update } = room;
    const players = [0,1,2,3].map(i => (i+me)%4).filter(i => humans[i]);
    if (players.length > 1) {
      refreshSlot('update-seats', players.map(i => {
        const status = away?.[i] ? '已离线' : update.confirmed[i] ? '已确认' :
          update.deferred?.[i] ? '暂不更新' : '待确认';
        return '<div><span>' + (i === me ? '你' : esc(names[i])) + '</span>' +
          '<b' + (update.confirmed[i] ? ' class="confirmed"' : '') + '>' + status + '</b></div>';
      }).join(''));
    } else refreshSlot('update-seats','');
    const confirm = dialog.querySelector('[data-do=confirm-update]');
    confirm.disabled = pending || update.confirmed[me];
    confirm.textContent = update.confirmed[me] ? '等待其他玩家' : '更新并继续';
    const later = dialog.querySelector('[data-do=defer-update]');
    later.disabled = pending;
    later.textContent = update.confirmed[me] ? '撤销确认' : '稍后';
  }

  function present(force = false) {
    if (tab !== 'table' || !auth || room?.code !== auth.code || !offered(room)) {
      if (visible()) dialog.close();
      return;
    }
    const stamp = key(room);
    if (visible() && seen === stamp) return refresh();
    if (dialog.open && !visible()) return;
    if (!force && (seen === stamp || room.update.confirmed[room.me] || room.update.deferred?.[room.me])) return;
    seen = stamp;
    save('update-seen', seen, sessionStorage);
    modal('有新版本',
      '<div id="update-seats" aria-live="polite"></div>' +
      '<div class="update-actions">' + btn('update-cards', '先看余牌', 'quiet') +
      btn('defer-update', '稍后') + btn('confirm-update', '更新并继续', 'primary') +
      '</div>', 'update-sheet');
    refresh();
  }

  async function vote(action) {
    if (busy || pending || !visible() || !offered(room) || key(room) !== seen) return;
    const stamp = seen, round = room.round;
    pending = true;
    refresh();
    try {
      await command('upgrade', { action, version:room.update.version, round });
      if (!replacing && visible() && stamp === seen && room?.round === round) dialog.close();
    } finally {
      pending = false;
      refresh();
    }
  }

  dialog.addEventListener('close', () => {
    if (!dialog.open && !replacing) present();
  });
  return { follow, present, entry, vote, get replacing() { return replacing; } };
})();
