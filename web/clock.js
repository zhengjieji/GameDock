'use strict';
// The server owns the deadline. Only interpolate the presentation between snapshots.
let clockState = null,
  clockStart = 0;
function syncClock(data) {
  clockStart = performance.now();
  clockState = data;
  refreshClock();
}
function clockFace(r) {
  return (
    '<span class="turn-clock" id="turn-clock" role="timer" aria-live="off" title="' +
    (r.paused ? '已暂停' : !r.humans[r.turn] ? '等待出牌' : r.seconds ? '剩余时间' : '已用时间') +
    '">' +
    '<svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="18" pathLength="100" /></svg>' +
    '</span>'
  );
}
function refreshClock() {
  const r = clockState,
    el = $('turn-clock');
  if (!r || tab !== 'table' || !el || isEnd(r) || r.phase === 'lobby' || r.turn == null) return;
  const running = r.paused ? 0 : performance.now() - clockStart;
  const bot = !r.humans[r.turn];
  const elapsed = r.elapsed_ms + running;
  const left = r.remaining_ms == null ? null : Math.max(0, r.remaining_ms - running);
  const seconds = left == null ? Math.floor(elapsed / 1000) : Math.ceil(left / 1000);
  const ratio = r.turn_ms ? Math.max(0, Math.min(1, left / r.turn_ms)) : 1;
  const caption = bot
    ? '•••'
    : left == null
      ? Math.floor(seconds / 60) + ':' + number(seconds % 60)
      : seconds + 's';
  const b = $('clock-value');
  if (b) {
    if (b.textContent !== caption) b.textContent = caption;
    b.classList.toggle('urgent', !bot && left != null && seconds <= 5);
  }
  el.classList.toggle('urgent', !bot && left != null && seconds <= 5);
  el.classList.toggle('open', left == null);
  el.querySelector('circle').style.strokeDasharray = ratio * 100 + ' 100';
  el.setAttribute('aria-label', bot ? '正在出牌' : (left == null ? '已用' : '剩余') + seconds + ' 秒');
  if (!bot && r.me === r.turn && left != null && !r.paused) gdSound.tick(seconds);
}
setInterval(refreshClock, 100);
function clockSelect(seconds, id = 'clock-setting') {
  const lengths = [...new Set([0, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, seconds])].sort(
    (a, b) => a - b
  );
  return (
    '<select aria-label="出牌时限" id="' +
    id +
    '">' +
    lengths
      .map(
        (s) =>
          '<option value="' +
          s +
          '" ' +
          (s === seconds ? 'selected' : '') +
          '>' +
          (s ? s + ' 秒' : '不限时') +
          '</option>'
      )
      .join('') +
    '</select>'
  );
}
document.addEventListener('change', async (e) => {
  if (e.target.id !== 'clock-setting' || !room) return;
  const seconds = Number(e.target.value);
  try {
    await command('clock', { seconds });
    if (room.solo) save('seconds', room.seconds);
    if (room.seconds === seconds && room.solo) dialog.close();
  } catch (err) {
    e.target.value = String(room.seconds);
    fail(err);
  }
});
function soundEnabled() {
  const s = gdSound.settings();
  return s.volume > 0 && (s.effects || s.voice);
}
function soundPanel() {
  const s = gdSound.settings(),
    st = gdSound.status();
  const check = (key, title) =>
    '<label class="check">' +
    title +
    '<input type="checkbox" data-sound="' +
    key +
    '" ' +
    (s[key] ? 'checked' : '') +
    '></label>';
  modal(
    '声音设置',
    check('effects', '牌桌音效') +
      check('voice', '中文报牌') +
      '<label>音量<input type="range" min="0" max="100" value="' +
      Math.round(s.volume * 100) +
      '" id="volume"><output id="volume-label">' +
      Math.round(s.volume * 100) +
      '%</output></label>' +
      (st.onlineAvailable
        ? check('online', '在线中文语音') + '<small>开启后，系统语音服务会接收公开报牌用语。</small>'
        : '') +
      '<small id="audio-note"></small><div class="inline end">' +
      btn('listen', icon('sound') + '试听') +
      btn('close', '完成', 'primary mini') +
      '</div>',
    'sound-panel'
  );
  function update() {
    const el = main.querySelector('[data-do=audio]');
    if (el) el.innerHTML = icon(soundEnabled() ? 'sound' : 'mute');
    if ($('audio-note')) $('audio-note').textContent = gdSound.status().note || '';
  }
  update();
  window.addEventListener('gd-sound-change', update);
  dialog.addEventListener('close', () => window.removeEventListener('gd-sound-change', update), {
    once: true,
  });
  for (const input of dialog.querySelectorAll('[data-sound]'))
    input.onchange = () => {
      gdSound.set({ [input.dataset.sound]: input.checked });
      update();
    };
  $('volume').oninput = (e) => {
    gdSound.set({ volume: Number(e.target.value) / 100 });
    $('volume-label').textContent = e.target.value + '%';
    update();
  };
}
