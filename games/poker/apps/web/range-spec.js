'use strict';
// Class grammar shared by the study editor and the call calculator.
// Exact suits, duplicate handling and weights belong to the respective editor.
window.expandPokerClasses=(()=>{
  const ranks='AKQJT98765432';
  const shape=/^([AKQJT98765432])([AKQJT98765432])([so]?)$/;
  function readClass(token){
    const m=shape.exec(token);
    if(!m)throw Error('起手牌格式有误，请按 QQ、AK、AKs 或 AKo 的格式填写。');
    const high=ranks.indexOf(m[1]),low=ranks.indexOf(m[2]),suffix=m[3];
    if(high>low||high===low&&suffix)throw Error('点数较大的牌写在前面，对子无需标注 s 或 o。');
    return {high,low,suffix,pair:high===low};
  }
  function expand(segment){
    const plus=segment.endsWith('+'),terms=(plus?segment.slice(0,-1):segment).split('-');
    if(terms.length>2||plus&&terms.length!==1)throw Error('每一段只能使用一个 + 或连字符。');
    const first=readClass(terms[0]),last=terms.length===2?readClass(terms[1]):first;
    if(first.pair!==last.pair||!first.pair&&first.high!==last.high||first.suffix!==last.suffix)
      throw Error('两端须同为对子，或保持高牌与花色类型相同。');
    const end=plus?(first.pair?0:first.high+1):last.low,result=[];
    for(let k=Math.min(first.low,end);k<=Math.max(first.low,end);k++){
      const n=ranks[first.pair?k:first.high]+ranks[k];
      if(first.pair||first.suffix)result.push(n+first.suffix);
      else result.push(n+'s',n+'o');
    }
    return result;
  }
  return expand;
})();
