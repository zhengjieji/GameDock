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

  // Round portraits share an eye shape, with light from the upper left.
  function eyes(x, y, r, ink, iris) {
    return [x, 100 - x]
      .map(
        (cx) =>
          oval(cx, y, r, r * 1.14, ink) +
          oval(cx, y + r * 0.54, r * 0.59, r * 0.37, iris) +
          circle(cx - r * 0.3, y - r * 0.46, r * 0.31, '#fff')
      )
      .join('');
  }

  function corgi() {
    const edge = '#8f472a',
      ink = '#3a2829',
      fur = '#f7a44d',
      cream = '#fff8e9';
    return [
      circle(50, 50, 50, '#a4e0cb'),
      path('M7 73Q45 92 94 72A50 50 0 0 1 7 73', '#75c4ad'),
      path('M24 89Q50 60 76 89Q53 107 24 89', '#bf6438', edge, 2.5),
      path('M29 87Q52 74 71 87L64 96Q50 101 35 96Z', '#247583'),
      circle(50, 94, 4, '#ffce5d', edge, 1.5),
      mirror(
        path('M15 51Q3 26 14 12Q20 6 40 32L32 45Z', fur, edge, 2.7) +
          path('M18 41Q12 29 17 20Q22 16 33 35Z', '#cc6447') +
          path('M18 41L18 27Q21 24 32 36Z', '#ffb2a1')
      ),
      path(
        'M50 24C72 24 82 36 86 50Q93 57 91 64L88 63Q88 74 74 82Q51 95 26 82Q12 74 12 63L9 64Q7 57 14 50C18 36 28 24 50 24Z',
        fur,
        edge,
        2.8
      ),
      path('M19 48Q29 19 61 27C42 27 26 39 19 48', '#ffd28a'),
      path(
        'M14 63Q18 53 28 57Q43 61 44 42Q45 31 50 28Q55 31 56 42Q57 61 72 57Q82 53 86 63Q84 73 71 81Q50 92 29 81Q16 73 14 63',
        cream
      ),
      mirror(pen('M25 44Q30 40 34 41', cream, 4.4) + oval(23, 63, 5.5, 3.5, '#ffa596')),
      eyes(32, 54, 5.1, ink, '#976047'),
      path('M40 67Q50 72 60 67C59 85 41 85 40 67', ink, ink, 2.2),
      path('M43 74Q50 70 57 74Q56 80 50 80Q44 80 43 74', '#fa7a80'),
      pen('M37 65Q40 72 50 65Q60 72 63 65M50 61V65', ink, 2.5),
      path('M43 58C44 54 56 54 57 58Q57 61 50 64Q43 61 43 58', ink),
      oval(48, 57.5, 2.6, 1.1, '#8e7363'),
    ];
  }

  function shorthair() {
    const edge = '#3a445e',
      ink = '#232639',
      fur = '#899dbb',
      tuft = '#566b8f';
    return [
      circle(50, 50, 50, '#ffdfa0'),
      path('M7 73Q54 94 93 73A50 50 0 0 1 7 73', '#f2bb70'),
      path('M23 87Q50 61 77 87Q53 107 23 87', tuft, edge, 2.5),
      path('M30 88L50 84L70 88L62 96Q50 99 38 96Z', '#e07b55'),
      circle(50, 94, 4, '#ffd47b', '#8b513b', 1.6),
      mirror(
        path('M13 50Q7 17 15 16Q23 13 38 29L34 41Z', fur, edge, 2.8) +
          path('M18 38Q15 28 18 23Q21 21 32 33Z', '#ed9b9e', tuft, 2)
      ),
      path(
        'M50 23C77 23 91 39 91 61C91 79 73 89 50 89C27 89 9 79 9 61C9 39 23 23 50 23Z',
        fur,
        edge,
        2.8
      ),
      path('M14 51Q25 16 65 28Q38 24 14 51', '#bfcce0'),
      path('M45 25Q50 23 55 25Q52 42 50 42Q48 42 45 25', tuft),
      mirror(
        path('M28 29L35 27Q43 41 40 41Q36 41 28 29M11 52L23 57L11 58M11 62L22 64L13 68', tuft) +
          pen('M28 44L35 45', edge, 2.7)
      ),
      path('M13 65Q23 74 34 65Q50 54 66 65Q77 74 87 65Q86 85 50 87Q14 85 13 65', '#cdd9e7'),
      mirror(
        circle(32, 55, 8, '#ffcf6a', edge, 1.9) +
          oval(24, 66, 5, 2.8, '#f6aaab') +
          pen('M23 70L8 71M25 74L13 79', edge, 2)
      ),
      eyes(32, 55, 5.3, ink, '#606d90'),
      mirror(oval(43, 68, 9, 7, '#f6f5ef')),
      pen('M41 68Q44 74 50 68Q56 74 59 68M50 65V68', ink, 2.6),
      path('M46 63Q50 61 54 63Q54 66 50 67Q46 66 46 63', '#cb7777', ink, 1.7),
    ];
  }

  function bunny() {
    const edge = '#885876',
      ink = '#4c2c42',
      fur = '#fffafa',
      under = '#e8d9ed';
    return [
      circle(50, 50, 50, '#d3bbef'),
      path('M7 73Q46 91 93 73A50 50 0 0 1 7 73', '#b49fd7'),
      path('M25 89Q50 66 75 89Q50 106 25 89Z', under, edge, 2.6),
      path('M48 92L37 89L37 97L50 94L62 97L62 88Z', '#f06288', edge, 1.3),
      path('M30 48C18 32 19 10 28 8C40 6 45 26 45 43', fur, edge, 2.8),
      path('M32 42C26 27 26 16 30 15Q36 15 39 39Z', '#fba4b9'),
      path('M55 41C55 25 66 5 76 12Q83 16 78 31L69 46Z', fur, edge, 2.8),
      path('M60 40Q63 20 76 15Q79 21 66 42Z', '#fba4b9'),
      path('M68 21Q77 4 82 19C85 29 74 34 70 28Q68 25 68 21', fur, edge, 2.3),
      path(
        'M50 33C73 33 84 46 88 63Q91 76 77 84Q67 90 50 90Q33 90 23 84Q9 76 12 63C16 46 27 33 50 33Z',
        fur,
        edge,
        2.8
      ),
      path('M14 63Q18 84 50 84Q82 84 86 63Q89 88 50 88Q11 88 14 63', under),
      mirror(oval(24, 70, 7, 4, '#ffb4bd') + pen('M29 48Q32 46 35 47', '#bc8394', 2.1)),
      eyes(32, 59, 5.6, ink, '#ac6678'),
      path('M44 71Q50 72 56 71Q56 79 50 79Q44 79 44 71', '#eb7690', ink, 2),
      pen('M41 69Q44 74 50 69Q56 74 59 69M50 66V69', ink, 2.4),
      path('M46 64Q50 62 54 64Q54 67 50 67Q46 67 46 64', '#de7790'),
    ];
  }

  function fox() {
    const ink = '#362634',
      fur = '#ef6f35',
      edge = '#983e2b',
      cream = '#fff4d8';
    return [
      circle(50, 50, 50, '#b4dcfa'),
      path('M7 73Q43 89 93 73A50 50 0 0 1 7 73', '#8bb7e1'),
      path('M24 89Q50 58 76 89Q50 107 24 89', fur, edge, 2.7),
      path('M37 89L50 97L63 89L50 80Z', cream),
      mirror(
        path('M12 52Q6 23 15 12Q26 12 41 32Z', fur, edge, 2.8) +
          path('M10 31Q10 16 15 12Q24 12 30 20Q16 22 10 31', ink) +
          path('M16 44L17 24Q25 24 33 37Z', '#883f41') +
          path('M17 43L17 30L23 36L23 32L30 39Z', cream)
      ),
      path(
        'M50 25Q72 25 83 49L92 54L88 56L94 63Q88 76 67 82L50 89L33 82Q12 76 6 63L12 56L8 54L17 49Q28 25 50 25',
        fur,
        edge,
        2.8
      ),
      path('M24 42Q38 19 65 31Q41 26 24 42', '#ffac56'),
      path('M12 59Q31 56 50 70Q69 56 88 59L85 63L91 64Q84 76 64 81L50 87L36 81Q16 76 9 64L15 63Z', cream),
      mirror(path('M24 48Q29 40 37 45Q34 50 24 48', cream) + oval(24, 66, 6, 3.5, '#ffae89')),
      pen('M25 56Q34 48 39 57', ink, 3.8),
      oval(67, 55, 4.8, 6, ink),
      circle(65.5, 52.5, 1.7, '#fff'),
      pen('M42 72Q49 79 59 70', ink, 2.7),
      path('M44 64Q50 61 56 64Q57 68 50 71Q43 68 44 64', ink),
      oval(48, 65, 2, 1, '#9c7971'),
    ];
  }
  const avatars = [corgi, shorthair, bunny, fox].map((draw) => svg('avatar', 100, draw()));
  // The two jesters use different caps, expressions and collars so the silhouettes
  // stay distinct even when the cards are monochrome.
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
    avatar: (seat) => avatars[seat] || avatars[0],
    joker: (big) => kings[big ? 1 : 0],
  });
})();
