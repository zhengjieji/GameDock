export const ROUTES={
    "btn_bb": [6, 3, 5, 1, 2, 200, 0, 5, 0],
    "nine": [9, 4, 6, 1, 2, 200, 0, 5, 13],
    "hj_btn": [6, 1, 3, 1, 2, 200, 0, 5, 17],
    "utg_co": [6, 0, 2, 1, 2, 200, 0, 5, 16],
    "early": [9, 0, 1, 1, 2, 200, 0, 5, 15],
    "heads_up": [2, 0, 1, 1, 2, 200, 0, 5, 20],
    "hu_deep": [2, 0, 1, 1, 3, 450, 0, 8, 25],
    "three": [3, 0, 2, 2, 5, 250, 0, 12, 38],
    "four": [4, 0, 1, 2, 5, 250, 0, 12, 38],
    "five": [5, 0, 2, 5, 10, 300, 1, 22, 68],
    "six": [6, 1, 3, 5, 10, 1000, 0, 25, 83],
    "seven": [7, 2, 4, 1, 3, 450, 0, 8, 25],
    "eight": [8, 3, 5, 2, 5, 250, 0, 12, 38],
    "short": [9, 4, 6, 10, 20, 400, 2, 40, 116],
    "cold5": [5, 0, 1, 1, 2, 200, 0, 5, 0],
    "cold6": [6, 0, 1, 1, 2, 200, 0, 5, 0],
    "cold7": [7, 0, 1, 1, 2, 200, 0, 5, 0],
    "cold8": [8, 0, 1, 1, 2, 200, 0, 5, 0],
    "cold9": [9, 0, 1, 1, 2, 200, 0, 5, 0]
};

export const MENUS={
    "half": [],
    "dual": [["flop", [33, 75], [70], 1, false]],
    "probe": [["flop", [25, 66], [], 0, false]],
    "raise": [["flop", [33], [75], 1, false]],
    "barrel": [["flop", [33], [], 0, false], ["turn", [50, 125], [], 0, false],
               ["river", [75], [], 0, false]],
    "river": [["flop", [33], [], 0, false], ["turn", [66], [], 0, false],
              ["river", [33, 100], [], 0, false]],
    "commit": [["flop", [33], [], 1, true], ["turn", [50], [], 0, true],
               ["river", [], [], 0, true]],
    "pressure": [["flop", [33], [], 0, false], ["turn", [75], [75], 1, false],
                 ["river", [100], [], 0, false]],
    "polar": [["flop", [33, 100], [], 0, false], ["river", [75], [], 0, true]]
};

export const CATALOG={
    "wide": ["btn_bb", "2c 5d 8s", "half"],
    "threebet": ["nine", "Js 8h 4c", "half"],
    "dual": ["nine", "Js 8h 4c", "dual"],
    "connected": ["hj_btn", "Qs Tc 9c", "half"],
    "paired": ["utg_co", "Ks 7h 7c", "half"],
    "monotone": ["early", "9d 8d 6d", "half"],
    "heads_up": ["heads_up", "9s 8h 6c", "half"],
    "ace_high": ["cold9", "As 7d 2h", "dual"],
    "ace_draw": ["cold9", "As 7s 2h", "dual"],
    "ace_flush": ["cold9", "As 7s 2s", "dual"],
    "ace_pair": ["cold9", "As 7d 7h", "dual"],
    "short_broadway": ["short", "Qh Js Tc", "commit"],
    "short_dry": ["short", "Kh 8s 3d", "commit"],
    "short_wet": ["short", "8s 7s 6d", "commit"],
    "deep_low": ["hu_deep", "6s 4h 3d", "probe"],
    "deep_high": ["hu_deep", "Ad Qc 5c", "probe"],
    "three_flush": ["three", "Kh Th 3h", "river"],
    "three_wheel": ["three", "Ad 4d 2c", "river"],
    "four_mid": ["four", "Qc 9s 4h", "barrel"],
    "four_top_pair": ["four", "As Ah 3d", "barrel"],
    "four_middle_pair": ["four", "Qc 9s 9h", "barrel"],
    "five_dry": ["five", "Kh 8s 3d", "commit"],
    "five_wet": ["five", "8s 7s 6d", "commit"],
    "five_wheel": ["five", "Ad 4d 2c", "commit"],
    "six_raise": ["six", "Js 8h 4c", "raise"],
    "six_middle": ["six", "Ts 8s 4c", "raise"],
    "six_straight": ["six", "9c 8c 7h", "raise"],
    "seven_dry": ["seven", "Kh 8s 3d", "pressure"],
    "seven_wet": ["seven", "8s 7s 6d", "pressure"],
    "seven_monotone": ["seven", "Qs 7s 2s", "pressure"],
    "eight_broadway": ["eight", "Qh Js Tc", "polar"],
    "eight_ace": ["eight", "As 7s 2h", "polar"],
    "eight_pair": ["eight", "Qc 9s 9h", "polar"],
    "flat_btn": ["cold5", "Qs Tc 9c", "river"],
    "flat_mid": ["cold6", "Qs Tc 9c", "river"],
    "flat_early": ["cold7", "Qs Tc 9c", "river"],
    "flat_double": ["cold8", "As Ad Th", "probe"],
    "flat_trips": ["cold8", "8d 8s 8c", "probe"],
    "flat_flush": ["cold8", "9d 8d 6d", "probe"],
    "flat_wheel": ["cold8", "5d 4s 3c", "probe"]
};
export const PACK=new URL('../apps/arena-server/src/jobs/practice/pack/',import.meta.url);
export const BENCHMARKS=new URL('../docs/benchmarks/',import.meta.url);
export const BOOK='rrbook-1-8d736a0c7c6cbf62';
export const BOARDS=[
  'AsKh7d','AsKs7d','AsKh7h','AsKs7s','AdQh3c','AdQd3c','AdQh3d','AdQd3d',
  'KcQhJd','KcQcJd','KcQhJh','KcQcJc','Qs9h5d','Qs9s5d','Qs9h5h','Qs9s5s',
  'JdTh7c','JdTd7c','JdTh7h','JdTd7d','Ts9h8d','Ts9s8d','Ts9h8h','Ts9s8s',
  '7s6h5d','7s6s5d','7s6h5h','7s6s5s','6d4s2c','6d4d2c','6d4s2s','6d4d2d',
  'AsAhKd','AsAhKs','Kh5s5c','Kh5s5h','QsQh2c','QsQh2s','7h7s7d','2s2d2c'
];
export const PAIRED=Object.fromEntries([['six','raise'],['short','commit']].flatMap(([route,menu])=>
  BOARDS.map(b=>[route+'_'+b,[route,b.match(/../g).join(' '),menu]])));

export function definition(name){
  const [route,flop,menu]=CATALOG[name]??PAIRED[name];
  const settings=MENUS[menu].map(([street,bets,raises,max_raises,allow_all_in])=>({street,bets,raises,max_raises,allow_all_in}));
  return {values:ROUTES[route],board:flop.split(' '),settings};
}
export function publicLine(name,version=BOOK){
  const {values,board,settings}=definition(name);
  const fields=settings.map(s=>[['flop','turn','river'].indexOf(s.street)+3,
    s.bets.join(','),s.raises.join(','),s.max_raises,Number(s.allow_all_in)].join('.'));
  return 'b2-'+values.join('-')+'-'+board.join('')+'-'+version+(fields.length?'~m1'+fields.join('!'):'');
}
export function bookQuery([players,first,second,sb,bb,buy_in,ante,opening,three],board){
  const history=Array.from({length:players},()=>({action:'fold'}));
  history[first]={action:'raise_to',to:opening};
  history[second]=three?{action:'raise_to',to:three}:{action:'call'};
  if(three) history.push({action:'call'});
  return {players,sb,bb,buy_in,ante,board,history};
}
