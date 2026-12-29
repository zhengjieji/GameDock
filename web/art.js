// Artwork uses local coordinates so any number of copies can appear on the same table.
(() => {
  'use strict';
  const path = (d, color, stroke, line = 2) =>
    `<path d="${d}" fill="${color}"${stroke ? ` stroke="${stroke}" stroke-width="${line}"` : ''}/>`;
  const oval = (x, y, rx, ry, color, stroke, line = 2) =>
    `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="${color}"${stroke ? ` stroke="${stroke}" stroke-width="${line}"` : ''}/>`;
  const circle = (x, y, r, color, stroke, line) => oval(x, y, r, r, color, stroke, line);
  const pen = (d, color, width = 2) => path(d, 'none', color, width);
  const mirror = (part) => part + `<g transform="translate(100 0) scale(-1 1)">${part}</g>`;
  const svg = (name, h, parts) =>
    `<svg class="${name}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 ${h}" fill="none" stroke-linecap="round" stroke-linejoin="round" focusable="false" aria-hidden="true">${parts.join('')}</svg>`;

  function jester(big) {
    const [ink, shadow, silk, light, trim, gleam, white, shade] = big
      ? ['#501a2d', '#9c1632', '#e5233d', '#ff6855', '#ffbb38', '#ffe989', '#fff9df', '#ffc08b']
      : ['#141a38', '#26315a', '#3c5084', '#718cc4', '#a9bdd4', '#e8f3ff', '#fcfbff', '#cdd3e7'];
    const bell = (x, y, r = 5) =>
      circle(x, y, r, trim, ink, 2.1) +
      circle(x - 1, y - 1.6, r * 0.46, gleam) +
      pen(`M${x - 1.5} ${y + 1}l3 2`, ink, 1.5);

    const tallCap = [
      path('M24 47Q10 18 30 7Q42 0 51 14Q59 26 54 46Z', shadow, ink, 2.5),
      path('M21 29Q20 15 32 10Q24 22 33 41Z', light),
      path('M33 44C31 23 58 1 77 7Q91 11 91 29Q75 16 64 45Z', silk, ink, 2.5),
      path('M60 42Q75 8 91 29Q75 20 66 45Z', shadow),
      path('M43 32Q55 9 77 10Q56 14 48 34Z', light),
      path('M24 46C18 13 53 2 68 16Q63 22 54 19Q42 20 45 42Z', trim, ink, 2.4),
      path('M27 38Q23 20 43 14Q31 21 32 34Z', gleam),
      path('M22 46C16 33 12 33 9 43C8 13 34 15 41 41Z', silk, ink, 2.3),
      path('M11 35Q17 23 28 38L22 43Q15 32 11 35', shadow),
      path('M62 42Q70 13 81 22Q94 29 91 45Q84 32 74 51Z', trim, ink, 2.4),
      path('M66 41Q75 20 79 25Q71 29 72 43Z', gleam),
      bell(48, 12, 4.6),
      bell(67, 16, 4.6),
      bell(91, 30, 4.6),
      bell(10, 45),
      bell(92, 47),
    ].join('');

    const lowCap = [
      path('M29 42Q8 6 25 6Q43 6 56 26L61 39Z', shadow, ink, 2.6),
      path('M23 29Q16 6 32 11Q25 14 27 24Z', light),
      path('M22 43C34 17 66 13 78 15Q93 16 92 48Q82 26 72 43Z', silk, ink, 2.7),
      path('M33 32Q43 20 63 19L47 31Z', light),
      path('M54 40Q71 15 85 27Q89 31 91 44Q86 26 71 43Z', shadow),
      path('M59 20L71 17L64 27L53 29Z', gleam),
      path('M74 17L84 19L82 27L69 25Z', trim),
      path('M30 43C24 10 8 25 9 50Q14 37 23 49Z', trim, ink, 2.5),
      path('M13 39Q14 27 20 27L18 35Z', gleam),
      bell(10, 52, 6.2),
      bell(89.5, 50, 6.2),
    ].join('');

    const ruff = [
      path('M15 93Q15 79 39 75L61 75Q86 78 85 93Q76 90 66 98L50 105L34 98Q24 90 15 93Z', silk, ink, 2.7),
      mirror(
        path('M50 86L32 75L12 75L22 85L27 83L30 98L42 92L50 104Z', big ? trim : white, ink, 2.4) +
          path('M44 85L21 78L39 91Z', big ? shadow : silk) +
          pen('M29 80L34 90', big ? gleam : shade, 2.3)
      ),
      path('M36 76L50 95L64 76Z', shadow, ink),
      big
        ? bell(50, 95, 6.1)
        : path('M50 86L58 95L50 105L42 95Z', trim, ink, 2.5) + path('M50 90L54 95L50 100L46 95Z', shadow),
      mirror(circle(15, 76, 3.6, trim, ink, 2)),
    ].join('');

    const face = [
      mirror(
        path('M31 36Q20 36 18 50Q12 59 22 60Q14 66 20 74Q28 78 32 73L37 47Z', shadow, ink, 2.4) +
          path('M22 51C14 50 17 64 29 65L31 58Z', shade, ink, 2.2) +
          pen('M20 70Q24 74 26 68', light, 2)
      ),
      path('M23 47Q23 32 50 32Q77 32 77 47Q74 70 57 81Q50 86 43 81Q26 70 23 47Z', white, ink, 2.7),
      path('M26 50Q26 44 42 41Q31 52 32 60Q34 69 48 81Q33 75 26 50', shade),
      path('M57 80Q73 64 71 47L75 48Q73 67 57 80', shade),
      big
        ? mirror(
            path('M34 53L39 60L36 67L31 60Z', silk) +
              pen('M31 51Q34 47 42 50', ink, 2.6) +
              pen('M33 56Q37 52 42 56', ink, 2.8)
          )
        : mirror(path('M28 49L43 53L38 67L33 60Z', silk) + pen('M31 48Q36 45 43 49', ink, 2.6)) +
          pen('M32 55Q37 52 42 56', ink, 3.4) +
          oval(63, 55, 4.8, 5.8, white, ink, 1.7) +
          oval(62, 55, 2.5, 3.8, ink),
      big
        ? oval(50, 60, 5.1, 4.3, silk, ink, 1.6) + oval(49, 58.5, 2, 1.1, white)
        : path('M49 54L45 60Q49 64 54 60Z', shade) + pen('M49 55L46 60L50 61', ink, 2),
      big
        ? path('M37 65Q50 71 63 65Q57 77 50 77Q43 77 37 65Z', silk, ink, 1.9) +
          path('M40 67Q50 70 60 67Q50 75 40 67', white)
        : path('M37 65Q52 72 65 63Q57 73 50 74Q43 73 37 65Z', ink, ink, 1.3) +
          path('M43 68Q53 71 62 66Q51 74 43 68', white),
      mirror(pen('M36 67L38 64', ink, 2.3)),
    ].join('');

    const band = [
      path('M22 48L20 39Q49 24 80 39L78 48Q49 36 22 48Z', trim, ink, 2.5),
      mirror(path('M25 41L29 37L34 39L30 43ZM35 38L39 34L43 37L39 41Z', shadow)),
      path('M50 29L57 37L50 45L43 37Z', ink),
      path('M50 32L54 37L50 41L46 37Z', big ? silk : gleam),
    ].join('');

    return svg('joker-art', 108, [
      ruff,
      `<g transform="rotate(${big ? -7 : 7} 50 63)">`,
      face,
      big ? tallCap : lowCap,
      band,
      '</g>',
    ]);
  }
  const kings = [jester(false), jester(true)];
  window.GDArt = Object.freeze({
    joker: (big) => kings[big ? 1 : 0],
  });
})();
