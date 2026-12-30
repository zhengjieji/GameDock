'use strict';
// The server owns the deadline. Only interpolate the presentation between snapshots.
let clockState = null,
  clockStart = 0;
function syncClock(data) {
  // State polling and the socket can deliver two readings of the same turn.
  if (
    clockState?.code === data.code &&
    clockState.seq === data.seq &&
    (clockState.elapsed_ms > data.elapsed_ms ||
      (clockState.next_in_ms != null && data.next_in_ms > clockState.next_in_ms))
  )
    return;
  clockStart = performance.now();
  clockState = data;
  refreshClock();
}
function expiredDialog(old, next) {
  if (!old || old.code !== next.code) return false;
  if (old.round !== next.round || (!isEnd(old) && isEnd(next))) return true;
  if (!old.seconds || !old.events || !next.events) return false;
  // The first tribute is private until the other payer acts. Conversely,
  // reconnecting after a full circuit can leave the same seat on turn.
  if (old.turn === old.me && old.turn !== next.turn) return true;
  return next.events.slice(old.events.length).some((e) => e.seat === next.me && e.timeout);
}
function dialogCountdown(seconds, label = '剩余') {
  if (!dialog.open) return;
  let timer = $('dialog-clock');
  if (seconds == null) return timer?.remove();
  if (!timer) {
    timer = document.createElement('span');
    timer.id = 'dialog-clock';
    timer.setAttribute('role', 'timer');
    timer.setAttribute('aria-live', 'off');
    $('title').after(timer);
  }
  const text = label + ' ' + seconds + ' 秒';
  if (timer.textContent !== text) timer.textContent = text;
  timer.classList.toggle('urgent', seconds <= 5);
}
function nextDealSeconds(r, precise = false) {
  if (r?.phase !== 'round_end' || r.next_in_ms == null) return null;
  const live = r.code === clockState?.code && r.seq === clockState?.seq;
  const reading = live ? clockState : r;
  const elapsed = !live || reading.paused ? 0 : performance.now() - clockStart;
  const seconds = Math.max(0, (reading.next_in_ms - elapsed) / 1000);
  return precise ? seconds : Math.ceil(seconds);
}
function nextDealClock(r) {
  const seconds = nextDealSeconds(r);
  return seconds == null ? '' :
    '<span class="deal-clock" role="timer" aria-live="off">' + seconds + 's</span>';
}
function clockFace(r) {
  return (
    '<span class="turn-clock" id="turn-clock" role="timer" aria-live="off" title="' +
    (r.paused ? '已暂停' : !r.humans[r.turn] || r.autoplay?.[r.turn] ? '等待出牌' : r.seconds ? '剩余时间' : '不限时') +
    '">' +
    '<svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="18" pathLength="100" /></svg>' +
    '</span>'
  );
}
function refreshClock() {
  const r = clockState,
    el = $('turn-clock');
  const next = nextDealSeconds(r);
  if (next != null) {
    if (room?.code === r.code && room?.seq === r.seq) syncUpdateWindow();
    const timer = document.querySelector('.deal-clock');
    const caption = next + 's';
    if (timer && timer.textContent !== caption) timer.textContent = caption;
    dialogCountdown(r.paused ? null : next, '下一副');
    return;
  }
  if (!r || tab !== 'table' || !el || isEnd(r) || r.phase === 'lobby' || r.turn == null) {
    dialogCountdown(null);
    return;
  }
  const running = r.paused ? 0 : performance.now() - clockStart;
  const bot = !r.humans[r.turn] || r.autoplay?.[r.turn];
  const left = r.remaining_ms == null ? null : Math.max(0, r.remaining_ms - running);
  const seconds = left == null ? null : Math.ceil(left / 1000);
  dialogCountdown(!r.paused && !bot && left != null && r.turn === r.me ? seconds : null);
  const ratio = r.turn_ms ? Math.max(0, Math.min(1, left / r.turn_ms)) : 1;
  const caption = bot ? '' : left == null ? '不限时' : seconds + 's';
  const b = $('clock-value');
  if (b) {
    if (b.textContent !== caption) b.textContent = caption;
    b.classList.toggle('urgent', !bot && left != null && seconds <= 5);
  }
  el.classList.toggle('urgent', !bot && left != null && seconds <= 5);
  el.classList.toggle('open', left == null);
  el.querySelector('circle').style.strokeDasharray = ratio * 100 + ' 100';
  el.setAttribute('aria-label', bot ? '正在出牌' : left == null ? '不限时' : '剩余 ' + seconds + ' 秒');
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
          (s ? '倒计时 ' + s + ' 秒' : '不限时') +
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
